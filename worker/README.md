# memoria-worker

Runs on a GPU machine and serves QMD's three models to the Memoria sidecar. It launches one `llama-server` per model, restarts them if they crash or hang, and puts a small authenticated HTTP API in front of them.

This has run on a Windows desktop with an RTX 5080 and llama.cpp b12110 and b12360, and on a Mac mini with an M4 Pro on Metal under launchd. [`docs/workers.md`](../docs/workers.md) has the measurements, the reranker decision, and what has not been verified. Start with the smoke script below.

## Requirements

- Node 26.13 or newer. The worker has no runtime npm dependencies and runs from source, so there is no install or build step.
- `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp), built for your GPU: CUDA on the desktop, Metal on a Mac.
- The three GGUF models: Qwen3-Embedding-0.6B, Qwen3-Reranker-0.6B and QMD's expansion model, in `MEMORIA_WORKER_MODEL_DIR`, QMD's cache (`~/.cache/qmd/models`) or at paths you set. [`docs/workers.md`](../docs/workers.md#the-models) says which files and how to fetch them. They hold about 4.9 GB together on a Mac. With the 4B reranker instead, they took about 9.6 GB of VRAM on an RTX 5080.

## Run it

```bash
cd worker
MEMORIA_WORKER_HOST=192.168.1.20 \
MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK=1 \
MEMORIA_WORKER_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
MEMORIA_WORKER_LLAMA_SERVER=/path/to/llama-server \
npm start
```

Then check every endpoint against real models:

```bash
MEMORIA_WORKER_URL=http://192.168.1.20:8383 MEMORIA_WORKER_TOKEN=... npm run smoke
```

From the sidecar, `MEMORIA_QMD_WORKER_URL=... npm run test:live` runs further sanity checks through the adapter.

### As a service

NSSM has run on the Windows desktop, and launchd on a Mac mini; [`docs/workers.md`](../docs/workers.md#what-has-and-has-not-been-verified) says what was checked.

**Windows desktop (NSSM).** The service restarts on failure and takes its `llama-server` children down with it. `-WhatIf` prints the plan, needs no elevation and changes nothing. The real run needs an elevated PowerShell.

```powershell
.\scripts\install-service.ps1 -BindHost 192.168.1.20 -AllowHttpOnPrivateNetwork -LlamaServer "C:\Program Files\llama\llama-server.exe" -TokenFile .\token.txt -WhatIf
.\scripts\install-service.ps1 -BindHost 192.168.1.20 -AllowHttpOnPrivateNetwork -LlamaServer "C:\Program Files\llama\llama-server.exe" -TokenFile .\token.txt
.\scripts\uninstall-service.ps1
```

It installs to `%ProgramFiles%\Memoria\memoria-worker` and runs as `NT SERVICE\memoria-worker`, with the token in a file only that account and Administrators can read. Logs land in `%ProgramData%\memoria-worker\logs` and rotate at 10 MiB. The script refuses a `llama-server` that anyone but administrators can change, because the service runs it. GPU access under this account has been confirmed on an RTX 5080. [`docs/deployment.md`](../docs/deployment.md#running-as-a-service) has the details.

**Mac (launchd).** Installs a launchd daemon, `com.memoria.worker`, that starts at boot and runs as the `--user` you name, with nobody logged in. Run it with `sudo`. The token goes to a mode 600 file in that user's `~/Library/Application Support/memoria-worker`, and the plist holds only its path. sudo drops the environment, so pass the token with `--token-file`. launchd does not rotate logs, so prune `~/Library/Logs/memoria-worker` yourself. An agent left by an earlier version of the script, which ran only while you were logged in, is stopped and removed. The daemon has not yet been run on a Mac; its files and modes are checked by tests with `--dry-run --root <dir> --home <dir>`, which loads nothing.

```bash
sudo ./scripts/install-launchd.sh --user "$USER" --token-file ./token.txt --host 192.168.1.30 --allow-http-on-private-network --llama-server /opt/homebrew/bin/llama-server
sudo ./scripts/uninstall-launchd.sh --user "$USER"
```

The uninstall removes the token and leaves the logs and any models.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `MEMORIA_WORKER_HOST` | `127.0.0.1` | Must be a literal loopback or private address. Wildcards, public addresses and host names are refused. |
| `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK` | `0` | Required to bind a non-loopback address: the worker serves plain http, so set it only where nobody else can read the link (an encrypted tunnel such as WireGuard, or a link that never leaves the machine). See [Requests](#requests). |
| `MEMORIA_WORKER_ALLOWED_HOSTS` | unset | DNS names a request may arrive under besides `localhost`, comma-separated. An IP address always works. |
| `MEMORIA_WORKER_PORT` | `8383` | Port. |
| `MEMORIA_WORKER_TOKEN` | unset | Bearer token. Required off loopback. At least 16 characters. For development: services use the file below. |
| `MEMORIA_WORKER_TOKEN_FILE` | unset | Read the token from this file at startup: one line of UTF-8, with surrounding whitespace ignored. Setting both is an error. On POSIX the worker refuses to start if group or others have any access to the file (`chmod 600`). |
| `MEMORIA_WORKER_LLAMA_SERVER` | `llama-server` | The binary. |
| `MEMORIA_WORKER_MODEL_DIR` | unset | Where to find models. Unset means `$XDG_CACHE_HOME/qmd/models`, else `~/.cache/qmd/models`. |
| `MEMORIA_WORKER_ROLES` | `embed,rerank,generate` | Which models this machine serves. |
| `MEMORIA_WORKER_<ROLE>_MODEL` | unset | Explicit model path for `EMBED`, `RERANK` or `GENERATE`. The sidecar rejects an embedding file with a different name from its index's. |
| `MEMORIA_WORKER_<ROLE>_URL` | unset | Use an already-running `llama-server` instead of launching one. Must be a literal loopback or private address. |
| `MEMORIA_WORKER_<ROLE>_API_KEY` | unset | The key for that server, if it has one. Launched servers get a new random key at every start. |
| `MEMORIA_WORKER_<ROLE>_PARALLEL` | `4`, `2`, `1` | Slots for embed, rerank and generate. Also the worker's concurrency limit for that role. |
| `MEMORIA_WORKER_LLAMA_BASE_PORT` | `8384` | First of three loopback ports for the children. |
| `MEMORIA_WORKER_GPU_LAYERS` | `999` | `--n-gpu-layers`. `0` runs on CPU. |
| `MEMORIA_WORKER_WARMUP` | `1` | One small request per model after they load. |
| `MEMORIA_WORKER_MAX_QUEUE` | `256` | Requests that may wait per role before new ones get a 503, without their bodies being read. |
| `MEMORIA_WORKER_MAX_BUFFERED_BYTES` | `268435456` | Request bodies held in memory at once, across all requests. Past it, new ones get a 503. |
| `MEMORIA_WORKER_BODY_LIMIT_BYTES` | `33554432` | Largest request body. |
| `MEMORIA_WORKER_REQUEST_TIMEOUT_MS` | `120000` | Deadline for one call to `llama-server`. |
| `MEMORIA_WORKER_BUSY_LOAD_PER_CORE` | `0.9` | Report `busy` above this one-minute load per core. `0` disables. Windows has no load average, so this does nothing there. |
| `MEMORIA_WORKER_BUSY_VRAM_FREE_MB` | `0` | Report `busy` below this much free VRAM. `0` disables. |
| `MEMORIA_WORKER_BUSY_ON_THERMAL` | `1` | Report `busy` when macOS says the CPU is thermally limited. |

## The API

Every route needs `Authorization: Bearer <token>` when a token is set. Errors are `{ "error": "<code>", "message": "..." }`, and never repeat request content or `llama-server` output.

| Route | Body | Returns |
|---|---|---|
| `GET /health` | | `status` (`ok`, `busy`, `starting`), `busyReasons`, per-model `loaded`, `state` and `restarts`, `inFlight`, `queueDepth`, `vram`, `loadPerCore`, `cpuSpeedLimit` |
| `GET /capabilities` | | `operations`, model file names, `rerankTransport` |
| `POST /v1/embed` | `{ texts }`, up to 256 | `{ embeddings, model }`. The sidecar refuses vectors whose `model` is not its index's. |
| `POST /v1/rerank` | `{ query, documents }`, up to 1000 | `{ results: [{ index, score }], transport }` |
| `POST /v1/complete` | `{ prompt, grammar?, maxTokens?, temperature?, topK?, topP?, repeatLastN?, presencePenalty? }` | `{ text }` |
| `POST /v1/tokenize` | `{ text }` | `{ tokens }` |
| `POST /v1/tokenize-batch` | `{ texts }`, up to 256 | `{ tokens }`, one list per text |
| `POST /v1/detokenize` | `{ tokens }` | `{ text }` |

`busy` is advice for a dispatcher: the worker keeps serving requests. A role the machine does not serve returns 501, and a model still loading returns 503.

Text that would not fit the model's context is shortened by QMD's rules before it reaches `llama-server`. Rerank documents are cut to 4096 tokens, less 512 for the template, less the query. Embedding text over 2048 tokens is cut to 2044.

Models stay loaded for as long as the worker runs. Nothing unloads them when idle.

## Develop

`npm test` here runs the worker's tests, and `npm run test:coverage` runs them with the coverage gates. The sidecar's `npm test` and `npm run typecheck` also cover this directory. CI runs `npm ci`, `npm run typecheck`, ESLint and `npm run test:coverage` here in its own `Worker Build & Test` job.

Tests launch `test/fixtures/fake-llama-server.ts` as a real child process in place of `llama-server`. That proves supervision, routing and auth, and says nothing about real models.

| File | Role |
|---|---|
| `src/main.ts` | Process entry: resolve models, supervise, listen, warm up, stop. |
| `src/config.ts` | Environment variables. |
| `src/secret-file.ts` | Reads a secret from `<NAME>_FILE`. Kept identical to the sidecar's copy by a test. |
| `src/supervisor.ts` | Launches and restarts `llama-server`, with its flags. |
| `src/inference.ts` | The operations, against `llama-server`'s API. `RerankBackend` is the rerank seam. |
| `src/server.ts` | HTTP routes, auth, validation, concurrency limits. |
| `src/probes.ts` | Load, thermal and VRAM readings, and the `busy` policy. |
| `scripts/smoke.ts` | Exercises every endpoint of a running worker. |

## Requests

`POST` bodies must be sent as `application/json`, or the worker answers 415. A browser can send `text/plain` to any address with no preflight, and cannot send this. Any `Origin` gets a 403, and a host name not in `MEMORIA_WORKER_ALLOWED_HOSTS` gets a 421, though an IP address and `localhost` always work. The worker speaks plain http, so binding an address other than loopback, which should be one only an encrypted tunnel or this machine can reach, needs `MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK=1`, or `-AllowHttpOnPrivateNetwork` or `--allow-http-on-private-network` on the installers: see [`docs/deployment.md`](../docs/deployment.md).
