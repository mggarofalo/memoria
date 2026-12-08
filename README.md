# Memoria

Memoria is a self-hosted search service for one person's working record across several machines. It holds your Claude Code and Codex transcripts, notes and docs in one [QMD](https://github.com/tobi/qmd) index, and every machine you use searches that index over MCP, REST or a CLI.

QMD is a good on-device hybrid search engine: BM25, vectors and LLM reranking over Markdown. But it runs on one machine, its HTTP MCP transport binds to `localhost`, and it has no authentication. So each laptop and desktop ends up with its own index of its own sessions. Memoria puts an authenticated front door on a single QMD index, so a session on one machine can find what you did on another.

Memoria does not reimplement retrieval. QMD stays the engine, and its SQLite index is a derived file that can be rebuilt from the Markdown corpus at any time.

## Who it is for

Memoria is built for one person who works on more than one machine and wants one index. A typical setup:

- One always-on host runs the API and the sidecar.
- A GPU on that host or another machine runs the models.
- Each of your machines pushes its agent sessions when they end, and searches everything from Claude Code, Codex or the CLI.

## Who it is not for

Memoria is not built for a team. Each person's history adds to the storage and to the model work, and the design has one place for all of it to go:

- **One process owns one index.** The sidecar is the only process that opens the SQLite index, and the API assumes it is the only API instance talking to it ([configuration](docs/configuration.md#one-api-and-one-sidecar-with-nothing-between-them)). You cannot add instances to share the load.
- **The index is large compared with the text.** In a sizing test, 192 MB of documents made a 2.1 GB index, most of it vectors ([deployment](docs/deployment.md#sizing-the-host)). Every person's transcripts add to that.
- **Every new chunk must be embedded.** On an M4 Pro Mac mini, embedding ran at about 7 chunks a second. While a bulk embed runs, searches on the same GPU lose their vectors and fall back to keywords and reranking until it ends.
- **Every reranked search runs a model.** The reranker scores each query's candidates on the worker. On the same Mac a reranked search took a median of 5.5 seconds at the default 40 candidates ([workers](docs/workers.md#the-models)).
- **Few searches run at once.** By default the sidecar runs 4 searches together, queues 16 more for up to 10 seconds, and turns the rest away with `503`. That limit is set against its 4 GiB heap.

One person's searches rarely overlap. A team's would, and each person's backlog would make every embed and every index scan longer.

## How it works

```mermaid
flowchart TB
    subgraph machines["Your machines"]
        agents["Claude Code and Codex"]
        cli["memoria CLI"]
        hook["Session-end hook"]
    end

    subgraph host["API host"]
        api["Memoria.Api<br/>API keys, scopes, rate limits, audit, redaction"]
        sidecar["memoria-qmd sidecar<br/>QMD SDK, the only process that opens the index"]
        corpus[("Markdown corpus<br/>durable")]
        index[("index.sqlite<br/>derived, rebuildable")]
    end

    worker["memoria-worker<br/>llama-server: embedding, reranking, query expansion"]

    agents -- "MCP over HTTPS, API key" --> api
    cli -- "REST over HTTPS, API key" --> api
    hook -- "POST /v1/ingest/session" --> api
    api -- "private bridge network, secret" --> sidecar
    sidecar --> corpus
    sidecar --> index
    sidecar -- "model calls, worker token" --> worker
```

Requests pass through these stages:

1. A client calls the API with an API key. Each key is scoped to named collections and has its own rate limit. The API writes each keyed request to an audit log.
2. On ingest, the API redacts credentials before anything is written, then the sidecar writes the Markdown and queues a reindex.
3. On search, the sidecar runs QMD in-process: full-text and vector search, fusion, then reranking.
4. The sidecar sends embedding, reranking and query expansion to a worker. With no worker up, search still answers from BM25 alone and says it is degraded.

| Component | Stack | Role |
|---|---|---|
| `Memoria.Api` | ASP.NET Core (.NET 10) | REST API, outward MCP server, API-key auth, ingest |
| `Memoria.Core` | .NET 10 class library | Document envelope, search contracts, redaction, session rendering, sidecar client |
| `sidecar/` (`memoria-qmd`) | TypeScript, Node 26, QMD SDK | REST over the QMD SDK, and the only process that opens the index. It publishes no port: only the API reaches it, on their own bridge network, with a secret |
| `worker/` (`memoria-worker`) | TypeScript, Node 26, `llama-server` | Serves QMD's models to the sidecar from a GPU host, either another machine over WireGuard or the same Mac. The sidecar runs no model itself |
| `cli/` (`memoria`) | Go, cobra, OS keyring | Client: search, documents, keys, folder sync, migration from local QMD, an MCP bridge and self-update |
| QMD | GGUF models, SQLite | Retrieval engine, never exposed directly |

Container images publish to `ghcr.io/mggarofalo/memoria` (the API) and `ghcr.io/mggarofalo/memoria-qmd` (the sidecar).

### An example setup

This repository is developed against a single Mac mini. The API and the sidecar run in a Colima VM, and the worker runs on the same Mac as a launchd daemon, using the GPU through Metal. Clients reach the API over a private tailnet, and several machines push their sessions to it. [Single Mac host](docs/deployment.md#single-mac-host) and [`deploy/macos/`](deploy/macos/README.md) have the files and the measurements. A Linux host with workers on other machines over WireGuard is the other supported layout.

## Quick start

### 1. Run the server

The API host runs [`deploy/compose.yaml`](deploy/compose.yaml). Put its settings in `deploy/.env` and the worker tokens in `deploy/.env.workers`, as [deployment](docs/deployment.md#compose-on-the-api-host) describes. Then make the index, create the first admin key and start the services:

```bash
docker compose -f deploy/compose.yaml run --rm --no-deps memoria-qmd \
  scripts/init-index.mjs claude-sessions codex-sessions
docker compose -f deploy/compose.yaml run --rm --no-deps memoria-api \
  --bootstrap-admin-key homelab-admin
docker compose -f deploy/compose.yaml up -d
```

Put a reverse proxy with TLS in front of the API before any client outside the host connects ([reverse proxy and TLS](docs/deployment.md#reverse-proxy-and-tls)).

### 2. Run a worker

A worker needs Node 26.13 or newer, a `llama-server` build for your GPU, and three GGUF models. [`worker/README.md`](worker/README.md) shows how to run it, and [workers](docs/workers.md) covers the models, tokens and routing. On a Mac, `sudo worker/scripts/install-launchd.sh --user "$USER"` installs it as a daemon.

### 3. Install the CLI

Download the install script from a release, read it, then run it. The script checks the archive against the release's checksums.

```sh
curl --proto '=https' -fsSLO https://raw.githubusercontent.com/mggarofalo/memoria/v0.1.0/install.sh
less install.sh
sh install.sh --version v0.1.0
```

On Windows, use `install.ps1` the same way. [The CLI guide](docs/cli.md#install) covers both, and how to verify the build provenance on a first install.

### 4. Issue a key and log in

Use the admin key to issue a read key for each machine, scoped to the collections it should search. Then log in with that key:

```sh
memoria keys create --label laptop --scope read --collection claude-sessions --collection codex-sessions
memoria auth login --api-url https://memoria.example.com
memoria query "api key rotation" --limit 5
```

An admin key cannot search, by design. The CLI keeps the key in the OS keyring.

### 5. Point Claude Code and Codex at it

The CLI's MCP bridge uses the key stored by `memoria auth login`, so it never sits in a client config:

```sh
claude mcp add memoria -- memoria mcp
```

For Codex, add the same command to `~/.codex/config.toml`:

```toml
[mcp_servers.memoria]
command = "memoria"
args = ["mcp"]
```

A client can also call the API's MCP endpoint at `/mcp` directly with the key in an `Authorization` header ([configuration](docs/configuration.md#memoriamcp--the-outward-mcp-server)). The tools are `search`, `grep`, `get_document`, `get_documents`, `list_collections` and `status`. The agent skill in [`skills/memoria/`](skills/memoria/SKILL.md) teaches an agent how to use them.

### 6. Fill the corpus

You can fill the corpus in 3 ways:

- **Sessions.** A session-end hook on each machine sends each transcript to `POST /v1/ingest/session`. The hook is not in this repository. [What the hook has to do](docs/migration.md#what-the-hook-has-to-do) describes the contract.
- **Folders of Markdown.** `memoria sources` keeps a local folder in a collection, sending only what changed ([sync local folders](docs/cli.md#sync-local-folders)).
- **An existing QMD setup.** `memoria migrate` moves it to the server, then points your clients at Memoria. [The migration guide](docs/migration.md) has the order.

## Security

Agent transcripts routinely contain pasted credentials, `.env` contents and tokens captured in tool output. Memoria handles this in 3 ways:

- **Redaction runs at ingest,** before anything is indexed, and is on by default. Only an operator can turn it off, for one named collection in configuration. Do that only for a collection you are sure holds no credentials, because its search results can reach cloud models ([redaction policy](docs/configuration.md#redaction-policy)).
- **Keys are scoped to collections.** Issue keys for the collections a client needs, not one key for everything.
- **The sidecar is never exposed.** QMD has no authentication, so all traffic goes through the API.

Do not deploy an instance that indexes transcripts with redaction turned off.

## Documentation

| Guide | What it covers |
|---|---|
| [Deployment](docs/deployment.md) | Compose on the API host, the single-Mac layout, WireGuard, TLS, backups and sizing |
| [Inference workers](docs/workers.md) | The models, routing and failover, degraded mode, and what has been measured |
| [Configuration](docs/configuration.md) | API routes, keys and scopes, rate limits, audit, ingest and redaction |
| [CLI](docs/cli.md) | Install, update, login, search, keys, operations, folder sync, migration and the MCP bridge |
| [Migration](docs/migration.md) | Moving a local QMD setup to a Memoria server |
| [Releases](docs/releasing.md) | Versions, release assets and what each component stamps |
| [Sidecar](sidecar/README.md) | The `memoria-qmd` REST contract, its job queue and running it from a checkout |
| [Worker](worker/README.md) | Running `memoria-worker` and its API |

## Development

```bash
npm ci                             # at the root, first: installs the dev tooling and the git hooks
dotnet build Memoria.slnx          # build the API
dotnet test Memoria.slnx           # run tests
(cd cli && go build ./...)         # build the CLI
(cd cli && go test ./...)          # test the CLI
(cd sidecar && npm ci && npm test) # test the QMD sidecar
```

[AGENTS.md](AGENTS.md) has the full development guidance: requirements, quality gates, the git hooks and the architecture's invariants.

## Status

The latest release is [v0.1.0](https://github.com/mggarofalo/memoria/releases/tag/v0.1.0). It runs on the single-Mac setup above. A pool of workers, or a worker on a different machine from the sidecar, has not yet been run for real ([what has been verified](docs/workers.md#what-has-and-has-not-been-verified)).

## License

MIT. See [LICENSE](LICENSE).
