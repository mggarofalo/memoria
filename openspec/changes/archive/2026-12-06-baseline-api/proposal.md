## Why

Memoria had no specifications. This change records what Memoria.Api does today, so later changes can state their behaviour as deltas against a known baseline. It covers the API's access control, configuration, cross-cutting HTTP behaviour, and its read and operations surface. The ingest routes, the sidecar, the worker, deployment and the CLI follow in their own baseline changes.

## What Changes

- Add baseline specs for 13 capabilities, written from the code and its tests:
  - Access: `api-authentication`, `api-key-management`, `api-rate-limits`, `api-audit-log`.
  - Host: `api-configuration`, `request-tracing-and-errors`, `health-and-readiness`.
  - Reads: `corpus-search`, `document-retrieval`, `corpus-grep`, `collections-and-status`.
  - Other surfaces: `mcp-server`, `admin-operations`.
- No code changes. Where the code looks wrong, the spec describes what the code does, and the pull request lists the suspected bug instead.

Out of scope: the ingest routes and redaction, the sidecar, the worker, deployment, and the CLI.

Neither `src/Memoria.Api/openapi.json` nor `sidecar/openapi.json` changes. Nothing here can widen what a key reads or writes, or what reaches a log.

## Capabilities

### New Capabilities

- `api-authentication`: bearer API keys, auth modes, scopes, collection binding, client address and the failed-auth budget.
- `api-key-management`: the `/v1/admin/keys` routes, the bootstrap admin key and the control database.
- `api-rate-limits`: per-key request budgets, including the separate ingest budget.
- `api-audit-log`: what the audit trail records for each authenticated request, and what it never records.
- `api-configuration`: the `Memoria` options root, its defaults and the startup checks.
- `request-tracing-and-errors`: trace ids, request logging, problem documents and safe forwarding of sidecar errors.
- `health-and-readiness`: `/health`, `/ready` and the container health check.
- `corpus-search`: `POST /v1/search`.
- `document-retrieval`: reading one or many documents, globs, line ranges and byte budgets.
- `corpus-grep`: `POST /v1/grep`.
- `collections-and-status`: `/v1/collections` and `/v1/status` as a caller's scope sees them.
- `mcp-server`: the outward MCP server and its tools.
- `admin-operations`: the worker, queue and reindex routes under `/v1/admin`.

### Modified Capabilities

None.

## Impact

Documentation only: `openspec/specs/` gains 13 specs. No code, contract or configuration changes.
