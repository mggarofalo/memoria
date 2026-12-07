# Memoria on a single Mac

Files for running the API and the sidecar on a Mac, in a Colima VM of their own, with the
worker on the same Mac. The worker is installed with
[`worker/scripts/install-launchd.sh`](../../worker/scripts/install-launchd.sh), a launchd
daemon that runs as you with nobody logged in, bound to `127.0.0.1`. Everything else is [`deploy/compose.yaml`](../compose.yaml) and
[`deploy/backup.yaml`](../backup.yaml), unchanged.

| File | What it is |
|---|---|
| `install-colima-daemon.sh` | Writes a launchd daemon, `com.memoria.colima`, that runs `colima start memoria --foreground` at boot as the user you name. The VM is a profile of its own (`memoria`), separate from any other on the Mac: 4 CPUs, 8 GiB, a 100 GiB disk, vz and virtiofs by default, each one an option. Run with `sudo`. `--dry-run --root <dir>` writes the plist under `<dir>` and loads nothing. |
| `env.example` | The compose environment for this layout: loopback bind, the worker at `192.168.5.2` (the Mac's loopback as a Colima VM sees it), and the backup repository on the NAS. Copy to `~/.config/memoria/.env`, mode 600, and pass it with `--env-file`. |
| `env.workers.example` | The worker's token, for the file `MEMORIA_WORKER_TOKENS_ENV_FILE` names. Mode 600. |
| `backup-sftp.yaml` | An override for `backup.yaml` that puts its restic repository on an SFTP server, such as a NAS. It mounts the SSH key and the server's `known_hosts` as compose secrets. `snapshot`, `backup` and `restore` run unchanged. |
| `ssh_config` | The restic container's ssh settings, which `backup-sftp.yaml` mounts. Host, user and path come from `RESTIC_REPOSITORY`. |
| `backup.sh` | One backup, for a nightly host job to call: `snapshot`, then `backup`, then `forget --prune`, against the `memoria` profile's Docker socket and never an inherited `DOCKER_HOST`. It stops at the first failure, so `backup` never follows a failed `snapshot`. `--check` adds `restic check`, and `--dry-run` prints the commands. |

With the VM running, point compose at its socket:

```sh
export DOCKER_HOST="unix://$HOME/.colima/memoria/docker.sock"
C="docker compose --env-file $HOME/.config/memoria/.env -f deploy/compose.yaml"
$C up -d
$C -f deploy/backup.yaml -f deploy/macos/backup-sftp.yaml run --rm backup init   # once
```

A restore is the documented one ([docs/deployment.md](../../docs/deployment.md#restore)),
with `-f deploy/macos/backup-sftp.yaml` added.
