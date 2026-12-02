#!/usr/bin/env bash
# Take one Memoria backup on a Mac: snapshot, then backup, then forget, in that order, against
# the Docker in Memoria's own Colima profile. Meant to be called by a nightly host job.
#
#   MEMORIA_ENV_FILE=~/.config/memoria/.env ./deploy/macos/backup.sh [--check] [--dry-run]
#
# Fails, with a non-zero exit, when any step fails: backup never runs after a failed snapshot.
# --check also runs restic check. --dry-run prints the commands and runs nothing.
#
# The Docker socket is always the profile's, MEMORIA_COLIMA_PROFILE (memoria by default), and
# never an inherited DOCKER_HOST, which a host job may have pointed at another profile.
# Retention: MEMORIA_BACKUP_KEEP_DAILY, _WEEKLY and _MONTHLY, 7, 4 and 6 by default.
set -euo pipefail

check=0
dry_run=0
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

deploy="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="${MEMORIA_COLIMA_PROFILE:-memoria}"
export DOCKER_HOST="unix://${HOME}/.colima/${profile}/docker.sock"

compose=(docker compose -f "${deploy}/compose.yaml" -f "${deploy}/backup.yaml" -f "${deploy}/macos/backup-sftp.yaml")
if [ -n "${MEMORIA_ENV_FILE:-}" ]; then
  compose+=(--env-file "$MEMORIA_ENV_FILE")
fi

run() {
  if [ "$dry_run" -eq 1 ]; then
    echo "+ $*"
  else
    "$@"
  fi
}

if [ "$dry_run" -eq 0 ]; then
  # The VM may still be starting after a reboot.
  for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 10; done
  docker info >/dev/null || { echo "Docker is not answering on ${DOCKER_HOST}." >&2; exit 1; }
fi

echo "DOCKER_HOST=${DOCKER_HOST}"
run "${compose[@]}" run --rm snapshot
run "${compose[@]}" run --rm backup
run "${compose[@]}" run --rm backup forget --prune \
  --keep-daily "${MEMORIA_BACKUP_KEEP_DAILY:-7}" \
  --keep-weekly "${MEMORIA_BACKUP_KEEP_WEEKLY:-4}" \
  --keep-monthly "${MEMORIA_BACKUP_KEEP_MONTHLY:-6}"
if [ "$check" -eq 1 ]; then
  run "${compose[@]}" run --rm backup check
fi
