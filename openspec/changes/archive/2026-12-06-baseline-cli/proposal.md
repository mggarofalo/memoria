## Why

Memoria had no specifications. This change records what the `memoria` CLI, the migration from local QMD, the installers and the release process do today, so later changes can state their behaviour as deltas against a known baseline. The API is in `baseline-api`, and ingest, the sidecar, the worker and deployment are in `baseline-ingest-and-services`.

## What Changes

- Add baseline specs for 10 capabilities, written from the code and its tests:
  - The CLI: `cli-foundation`, `cli-credentials`, `cli-corpus-commands`, `cli-admin-commands`, `cli-mcp-bridge`, `cli-source-sync`.
  - Migration: `qmd-migration`.
  - Distribution: `cli-self-update`, `cli-installers`, `releases`.
- No code changes. Where the code looks wrong, the spec describes what the code does, and the pull request lists the suspected bug instead.

Out of scope: the server side of every route the CLI calls, which the API and sidecar specs cover.

Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. Nothing here can widen what a key reads or writes, or what reaches a log.

## Capabilities

### New Capabilities

- `cli-foundation`: global flags, how the server and key are chosen, the plain-http and redirect rules, output formats, terminal safety, exit codes and process hardening.
- `cli-credentials`: `memoria auth` and where a key is stored on each operating system.
- `cli-corpus-commands`: `query`, `grep`, `get`, `multi-get`, `collections` and `status`.
- `cli-admin-commands`: `keys`, the worker and queue commands, and `ready`.
- `cli-mcp-bridge`: `memoria mcp`, the stdio bridge to the server's MCP endpoint.
- `cli-source-sync`: `memoria sources` and `sources sync`.
- `qmd-migration`: `memoria migrate`, from planning to cutover and undo.
- `cli-self-update`: `memoria self-update`, `memoria version`, and how an update verifies a release.
- `cli-installers`: `install.sh` and `install.ps1`.
- `releases`: version computation, the release assets and the release gates.

### Modified Capabilities

None.

## Impact

Documentation only: `openspec/specs/` gains 10 specs. No code, contract or configuration changes.
