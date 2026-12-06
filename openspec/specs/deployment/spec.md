# deployment Specification

## Purpose

This capability covers what an operator sees when deploying Memoria from the shipped artifacts: the compose topology for the API host, the two container images, the first-run commands, and backup and restore. The code is `deploy/compose.yaml`, `deploy/backup.yaml`, `deploy/macos/` (`backup.sh`, `backup-sftp.yaml`, `install-colima-daemon.sh`), `Dockerfile`, `sidecar/Dockerfile`, and the snapshot and first-run scripts the sidecar image ships (`sidecar/scripts/snapshot-db.mjs`, `sidecar/scripts/init-index.mjs`). The checks that pin it are `scripts/e2e/compose.ts`, `scripts/e2e/compose-layout.ts`, `scripts/e2e/backup-restore.ts` and `sidecar/test/install-scripts.test.ts`. The API's and the sidecar's own HTTP behaviour, including the sidecar's `POST /queue:snapshot` route, belong to their own specs, and the GPU worker and its installers belong to `inference-worker`.

## Requirements

### Requirement: Compose refuses to start without its required settings
`deploy/compose.yaml` SHALL use the project name `memoria`, so every volume and network name starts with `memoria_`. It SHALL fail to resolve, with a message naming the variable, when `MEMORIA_VERSION`, `MEMORIA_SIDECAR_SECRET`, `MEMORIA_INGEST_DIGEST_KEY` or `MEMORIA_QMD_WORKERS` is unset. Both images SHALL run at the same `MEMORIA_VERSION` tag, `ghcr.io/mggarofalo/memoria:<version>` and `ghcr.io/mggarofalo/memoria-qmd:<version>`, with no default version.

#### Scenario: Missing version
- **WHEN** an operator runs `docker compose -f deploy/compose.yaml up -d` without `MEMORIA_VERSION`
- **THEN** compose stops with "set MEMORIA_VERSION to the release to run"

#### Scenario: Volume names
- **WHEN** the project is up with the default corpus volume
- **THEN** its volumes are named `memoria_memoria-data`, `memoria_memoria-qmd-index`, `memoria_memoria-qmd-config` and `memoria_memoria-corpus`

### Requirement: The sidecar is reachable only by the API
The `memoria-qmd` service SHALL publish no port. The `memoria-qmd` and `memoria-api` containers SHALL be the only members of the project's `memoria` bridge network. The API SHALL reach the sidecar at `http://memoria-qmd:8282` with the shared secret `MEMORIA_SIDECAR_SECRET`, with nothing between them.

#### Scenario: No published sidecar port
- **WHEN** an operator runs `docker port memoria-qmd`
- **THEN** it lists nothing

#### Scenario: Network membership
- **WHEN** an operator inspects the `memoria_memoria` network
- **THEN** it holds exactly the API container and the sidecar container

### Requirement: Only the API joins the reverse proxy's network
The API SHALL also join a bridge network named by `MEMORIA_PROXY_NETWORK`, default `memoria-proxy`, which a reverse proxy's own compose project joins as an external network. The sidecar SHALL NOT be on it. A container on that network alone SHALL reach the API on port 8080 and SHALL NOT reach the sidecar by service name, container name or address.

#### Scenario: Probe from the proxy network
- **WHEN** a container attached only to the proxy network requests `http://memoria-api:8080/health`, `http://memoria-qmd:8282/health`, and the sidecar's address on port 8282
- **THEN** the API answers 200 and each sidecar request fails to connect

### Requirement: The API's published port is loopback by default
The API SHALL publish container port 8080 on `${MEMORIA_BIND_ADDRESS}:8080`, where `MEMORIA_BIND_ADDRESS` defaults to `127.0.0.1`. The API image SHALL listen on `http://0.0.0.0:8080` inside the container.

#### Scenario: Default bind
- **WHEN** `MEMORIA_BIND_ADDRESS` is unset
- **THEN** the API is reachable at `127.0.0.1:8080` on the host and on no other host address

### Requirement: Both containers run unprivileged on a read-only root
Both services SHALL run with a read-only root filesystem, a `tmpfs` at `/tmp`, every Linux capability dropped, and `no-new-privileges:true`. The sidecar SHALL run as user `node`, uid 1000, and the API as the aspnet image's non-root `APP_UID`. Neither container SHALL be able to write to its own home directory, and both SHALL be able to write to `/tmp`.

#### Scenario: Hardened settings
- **WHEN** an operator inspects either container
- **THEN** `ReadonlyRootfs` is true, `CapDrop` is `["ALL"]`, and `SecurityOpt` is `["no-new-privileges:true"]`

#### Scenario: Users
- **WHEN** `id -u` runs in each container
- **THEN** the sidecar reports 1000 and the API reports a non-zero uid

### Requirement: The sidecar image cannot run a model
The sidecar image SHALL contain no llama.cpp binaries and no `.gguf` model file. It SHALL default to `MEMORIA_QMD_LLM=remote` and `MEMORIA_QMD_LLM_FALLBACK=0`, and compose SHALL also set `MEMORIA_QMD_WARMUP=0`. The image SHALL not include `npm`, `npx` or `corepack`.

#### Scenario: No model runtime
- **WHEN** the running sidecar is inspected for `node_modules/@node-llama-cpp`, loaded llama, CUDA or Vulkan libraries, and `.gguf` files
- **THEN** none is found, before and after a search

### Requirement: The sidecar image ships a working ripgrep
The sidecar image SHALL include Debian's `ripgrep`. The image build SHALL run the sidecar's own ripgrep probe and SHALL fail when the probe finds no usable version.

#### Scenario: Unusable ripgrep
- **WHEN** the installed `rg` lacks a flag the sidecar's grep uses
- **THEN** the image build fails

### Requirement: The stack serves degraded search with every worker down
With no worker reachable, the deployed stack SHALL still accept documents and answer searches from BM25, marked degraded. The API SHALL stay ready with status `degraded`, and strict readiness SHALL refuse.

#### Scenario: Search with no workers
- **WHEN** no worker answers and a document is written then searched through the API
- **THEN** the write returns 202, and the search finds it with `degraded: true` and reasons including `no_rerank` and `no_vectors`

#### Scenario: A worker comes up
- **WHEN** a worker on another host starts answering
- **THEN** the waiting embed job succeeds, and later searches have vectors and reranking

### Requirement: Worker tokens reach only the sidecar
Compose SHALL load the worker tokens into the sidecar alone, from the env file named by `MEMORIA_WORKER_TOKENS_ENV_FILE`, default `.env.workers` beside `compose.yaml`. The file SHALL be optional. Each line SHALL name a variable that `MEMORIA_QMD_WORKERS` lists as a worker's `tokenEnv`.

#### Scenario: Token file in another place
- **WHEN** `MEMORIA_WORKER_TOKENS_ENV_FILE` is an absolute path to a file holding `MEMORIA_WORKER_TOKEN_GPU=<token>`
- **THEN** the sidecar sees `MEMORIA_WORKER_TOKEN_GPU`, and the API container does not

### Requirement: Volumes hold the durable state at fixed paths
Compose SHALL mount `memoria-data` at the API's `/data`, where the control database is `/data/control.db`. It SHALL mount `memoria-qmd-index` at the sidecar's `/index`, `memoria-qmd-config` at `/config`, and the corpus at `/corpus`. The corpus SHALL be the `memoria-corpus` volume unless `MEMORIA_CORPUS` names a host directory. The sidecar image SHALL set `XDG_CACHE_HOME=/index`, `XDG_CONFIG_HOME=/config` and `MEMORIA_QMD_DB_PATH=/index/qmd/index.sqlite`.

#### Scenario: Host corpus
- **WHEN** `MEMORIA_CORPUS` is a host directory
- **THEN** the sidecar's `/corpus` is that directory

### Requirement: Health checks report liveness only
The API SHALL check health with `dotnet Memoria.Api.dll --health-check` every 30 seconds, with a 5-second timeout, a 10-second start period and 3 retries. The sidecar image SHALL check health by fetching `http://127.0.0.1:8282/health` inside the container every 30 seconds, with a 5-second timeout, a 30-second start period and 3 retries, passing on any 2xx answer. Neither check SHALL depend on the workers.

#### Scenario: Workers down
- **WHEN** every worker is down
- **THEN** both containers stay healthy

### Requirement: Shutdown leaves the sidecar time to drain
The sidecar service SHALL have a `stop_grace_period` of 15 seconds, and both services SHALL restart `unless-stopped`.

#### Scenario: Stop
- **WHEN** an operator runs `docker compose stop`
- **THEN** the sidecar gets 15 seconds before it is killed

### Requirement: Images report the release they were built from
Each image SHALL take a `MEMORIA_VERSION` build argument, default `0.0.0-dev`, and report it as its version. The sidecar image SHALL write it to `dist/VERSION`, and the API SHALL be published with it as its assembly version.

#### Scenario: Built version
- **WHEN** both images are built with `MEMORIA_VERSION=0.0.0-e2e-compose`
- **THEN** the API reports that version to a caller with a key, and the sidecar's `/health` reports the same

### Requirement: First run creates the index idempotently
Running `scripts/init-index.mjs <name> [<name> ...]` in the sidecar image SHALL create the index at `MEMORIA_QMD_DB_PATH` with one collection per name, rooted at `/corpus/<name>` with pattern `**/*.md`. It SHALL create a missing root with a `.memoria-root` marker file. A later run SHALL add only collections the index lacks and SHALL leave the others unchanged. It SHALL print `index at <path> holds: <names>`.

#### Scenario: Idempotent first run
- **WHEN** `init-index.mjs claude-sessions codex-sessions` runs twice
- **THEN** both runs print "holds: claude-sessions, codex-sessions", and the second adds nothing

### Requirement: First run refuses unsafe input
`init-index.mjs` SHALL exit 2 when no name is given, when a name does not match `^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$`, or when `MEMORIA_QMD_DB_PATH` is unset.

#### Scenario: Unsafe name
- **WHEN** `init-index.mjs ../etc` runs
- **THEN** it exits 2 with "Not a collection name: ../etc"

### Requirement: The API image bootstraps the first admin key
Running the API image with `--bootstrap-admin-key <label>` SHALL create an admin key in the control database and print it, without starting the server.

#### Scenario: First admin key
- **WHEN** `docker compose run --rm --no-deps memoria-api --bootstrap-admin-key compose-admin` runs on a new project
- **THEN** it prints a key of the form `mem_<hex>_<hex>`

### Requirement: Snapshot makes consistent, checked copies of the live databases
`deploy/backup.yaml` SHALL provide a `snapshot` service, in profile `backup`, that runs as root on the `memoria` network. It SHALL copy `/data/control.db` and `/index/qmd/index.sqlite` with SQLite's online backup into the staging volume, and check each copy with `integrity_check`. It SHALL give any `-wal` or `-shm` file it creates back to the database's owner.

#### Scenario: Services stopped
- **WHEN** `snapshot` runs with both services stopped
- **THEN** it prints `/data/control.db -> /staging/control.db`, and the services can still write afterwards

### Requirement: Snapshot gets the job queue from its holder
When a running sidecar holds the job queue's file, `snapshot` SHALL ask it for a copy with `POST /queue:snapshot` and verify that copy's size and SHA-256. When nothing holds the file, it SHALL copy the file directly. It SHALL send the secret only to `MEMORIA_SIDECAR_URL` and follow no redirect.

#### Scenario: Running sidecar
- **WHEN** `snapshot` runs while the sidecar runs and a job waits
- **THEN** it prints `/index/qmd/index.sqlite.queue.sqlite -> /staging/queue.sqlite, copied by the sidecar`

#### Scenario: Stopped sidecar
- **WHEN** `snapshot` runs with the sidecar stopped
- **THEN** it prints `... -> /staging/queue.sqlite, read directly`

### Requirement: A failed snapshot keeps the last staged set
The new copies SHALL replace the staged ones only when every copy succeeded. On any failure, `snapshot` SHALL leave the staged set unchanged, print `<target>: unchanged, so its last copy stays` for each target, and exit 1. A source database that does not exist SHALL be skipped and its old staged copy removed.

#### Scenario: Sidecar unreachable
- **WHEN** a sidecar holds the queue file but cannot be reached on the network
- **THEN** `snapshot` exits non-zero, says the sidecar did not copy it with "no answer", and the earlier staged copies stay

### Requirement: Backup stores the corpus, config and staged databases in restic
The `backup` service SHALL run restic 0.18.1, pinned by digest, with host name `memoria`, and back up `/backup` with tag `memoria`. `/backup` SHALL hold the corpus, the QMD config and the staged databases, all mounted read-only.

#### Scenario: Daily backup
- **WHEN** an operator runs `snapshot` and then `backup`
- **THEN** restic adds a snapshot tagged `memoria` that holds `corpus`, `qmd-config` and `databases`

### Requirement: The backup repository and password are configurable
The repository SHALL default to `/repository`, mounted from `MEMORIA_BACKUP_REPOSITORY` or the `memoria-backup-repository` volume, and `RESTIC_REPOSITORY` SHALL override it. The password SHALL come from the secret file `MEMORIA_BACKUP_PASSWORD_FILE`, and compose SHALL refuse to run the backup file without it.

#### Scenario: No password file
- **WHEN** `MEMORIA_BACKUP_PASSWORD_FILE` is unset
- **THEN** compose stops with "set MEMORIA_BACKUP_PASSWORD_FILE"

### Requirement: Restore writes only into empty volumes
The `restore` service, in profile `restore`, SHALL exit 2 with "refusing: <dir> already holds data" if any of `/data`, `/index`, `/config` or `/corpus` holds anything. Otherwise it SHALL restore the snapshot named by `MEMORIA_RESTORE_SNAPSHOT`, default `latest`.

#### Scenario: Volumes hold data
- **WHEN** `restore` runs against a running project
- **THEN** it exits non-zero with "already holds data", and the project's documents are unchanged

### Requirement: Restore puts every file back with its service's owner
A restore SHALL copy back the corpus, the QMD config, the index to `/index/qmd/index.sqlite`, the job queue's file when present, and the control database to `/data/control.db`. It SHALL make `/corpus`, `/config` and `/index` owned by 1000:1000 and `/data` by 1654:1654, and print `restored <snapshot>`.

#### Scenario: Restore into empty volumes
- **WHEN** every data volume is removed by name and `restore` runs
- **THEN** it prints "restored latest"
- **AND** after `up`, old keys work, documents read back byte for byte, the audit log is back, a waiting job runs, deleted documents stay deleted, and search returns results with vectors and reranking

### Requirement: The Mac backup script runs the steps in order
`deploy/macos/backup.sh` SHALL run `snapshot`, then `backup`, then `backup forget --prune` with `--keep-daily`, `--keep-weekly` and `--keep-monthly` from `MEMORIA_BACKUP_KEEP_DAILY`, `_WEEKLY` and `_MONTHLY`, defaults 7, 4 and 6. It SHALL stop with a non-zero status at the first failing step. `--check` SHALL add `backup check`, and `--dry-run` SHALL print the commands and run nothing. An unknown option SHALL exit 2.

#### Scenario: Dry run with check
- **WHEN** `backup.sh --dry-run --check` runs
- **THEN** it prints the snapshot, backup, forget and check commands in that order

#### Scenario: No check unless asked
- **WHEN** `backup.sh --dry-run` runs
- **THEN** no `backup check` is printed

### Requirement: The Mac backup script targets Memoria's own Docker
`backup.sh` SHALL always set `DOCKER_HOST` to `unix://$HOME/.colima/<profile>/docker.sock`, with profile `MEMORIA_COLIMA_PROFILE`, default `memoria`, and ignore an inherited `DOCKER_HOST`. It SHALL use `compose.yaml`, `backup.yaml` and `macos/backup-sftp.yaml`, and pass `MEMORIA_ENV_FILE` as `--env-file` when set. It SHALL wait up to 30 tries, 10 seconds apart, for Docker to answer.

#### Scenario: Inherited socket ignored
- **WHEN** `DOCKER_HOST` points at the `default` profile's socket
- **THEN** the script prints `DOCKER_HOST=unix://<home>/.colima/memoria/docker.sock`

### Requirement: SFTP repositories need a key and a known host
`deploy/macos/backup-sftp.yaml` SHALL require `RESTIC_REPOSITORY`, `MEMORIA_BACKUP_SSH_KEY_FILE` and `MEMORIA_BACKUP_KNOWN_HOSTS_FILE`. It SHALL give the `backup` and `restore` services the SSH key and known hosts file as secrets, with the shipped `ssh_config`.

#### Scenario: Missing known hosts
- **WHEN** `MEMORIA_BACKUP_KNOWN_HOSTS_FILE` is unset
- **THEN** compose stops with a message naming it

### Requirement: The Colima VM runs as a boot daemon under a user
`deploy/macos/install-colima-daemon.sh` SHALL install the launchd daemon `com.memoria.colima`, mode 644, in `/Library/LaunchDaemons`. It SHALL run `colima start <profile> --foreground --vm-type vz --mount-type virtiofs` with `--cpus`, `--memory` and `--disk`, defaults 4, 8 GiB and 100 GiB, as the `--user` account. It SHALL use `RunAtLoad`, `KeepAlive` and `ExitTimeOut` 90. Outside `--dry-run`, it SHALL require macOS and root.

#### Scenario: Dry run
- **WHEN** the script runs with `--dry-run --root <dir> --user alice --home /Users/alice`
- **THEN** it writes a plist under `<dir>/Library/LaunchDaemons` that runs the `memoria` profile in the foreground as `alice`, and loads nothing

### Requirement: The Colima installer refuses unsafe options
The Colima installer SHALL require `--user` and refuse `root`. It SHALL refuse the `default` profile, a profile name with characters other than letters, digits, `.`, `_` and `-`, and sizes that are not whole numbers above 0. A refused option SHALL write no plist.

#### Scenario: Default profile refused
- **WHEN** the script runs with `--profile default`
- **THEN** it exits 1 with "The default profile is not Memoria's", and no plist is written

#### Scenario: Bad size
- **WHEN** the script runs with `--memory 8g` or `--cpus 0`
- **THEN** it exits 1 with "whole numbers above 0"
