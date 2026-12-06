## Why

Memoria had no specifications. This change records what the ingest routes, redaction, the memoria-qmd sidecar, the inference worker and the deployment files do today, so later changes can state their behaviour as deltas against a known baseline. The API's access control and read surface are in `baseline-api`, and the CLI, migration and releases are in `baseline-cli`.

## What Changes

- Add baseline specs for 11 capabilities, written from the code and its tests:
  - Ingest and redaction in Memoria.Api and Memoria.Core: `document-ingest`, `session-ingest`, `rendered-ingest`, `redaction`.
  - The sidecar: `sidecar-service`, `sidecar-corpus-reads`, `sidecar-grep`, `sidecar-document-jobs`, `sidecar-remote-inference`.
  - The worker and deployment: `inference-worker`, `deployment`.
- No code changes. Where the code looks wrong, the spec describes what the code does, and the pull request lists the suspected bug instead.

Out of scope: the API's authentication, reads and operations routes, the CLI, migration, releases, and the mutation runner in `deploy/mutation-runner/`, which is internal development tooling.

Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. Nothing here can widen what a key reads or writes, or what reaches a log.

## Capabilities

### New Capabilities

- `document-ingest`: `POST` and `DELETE /v1/documents`, opting a collection in, version order and the rules shared by every ingest route.
- `session-ingest`: `/v1/ingest/session`, which renders Claude Code and Codex transcripts into markdown documents.
- `rendered-ingest`: `/v1/ingest/rendered`, which stores already rendered markdown when an old corpus moves in.
- `redaction`: redaction as a precondition of indexing, the rules it applies, the per-collection opt-out and the final check on rendered parts.
- `sidecar-service`: the sidecar's configuration, shared-secret auth, connection limits, errors, readiness, startup checks and shutdown.
- `sidecar-corpus-reads`: search, get and multi-get inside the sidecar.
- `sidecar-grep`: `POST /grep` with ripgrep over the documents the index holds.
- `sidecar-document-jobs`: document writes and deletes, the single job queue, dead letters and operator controls.
- `sidecar-remote-inference`: remote LLM mode, the worker pool, response checks and degraded search.
- `inference-worker`: memoria-worker, which supervises `llama-server` and serves QMD's models to the sidecar.
- `deployment`: the compose topology, container health checks, and backup and restore.

### Modified Capabilities

None.

## Impact

Documentation only: `openspec/specs/` gains 11 specs. No code, contract or configuration changes.
