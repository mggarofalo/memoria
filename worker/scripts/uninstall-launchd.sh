#!/usr/bin/env bash
# Stop and remove the memoria-worker launchd daemon, any agent an earlier
# install left, and the token. Logs and models stay in place.
#
#   sudo ./scripts/uninstall-launchd.sh --user "$USER"
#
# --dry-run --root <dir> removes the files under <dir> and --home, and touches
# no launchd domain, as in install-launchd.sh.
set -euo pipefail

label="com.memoria.worker"
user=""
home=""
dry_run=0
root=""

while [ $# -gt 0 ]; do
  case "$1" in
    --user) user="$2"; shift 2 ;;
    --home) home="$2"; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    --root) root="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

fail() { echo "$1" >&2; exit 1; }

if [ "$dry_run" -eq 0 ]; then
  [ "$(uname -s)" = "Darwin" ] || fail "This script is for macOS."
  [ "$(id -u)" -eq 0 ] || fail "Run it with sudo: a launchd daemon is removed by root."
fi
[ -n "$user" ] || fail "Pass --user, the account the worker ran as."
if [ -z "$home" ]; then
  home="$(dscl . -read "/Users/${user}" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p')"
  [ -n "$home" ] || fail "No home directory was found for ${user}. Pass --home."
fi

as_user() {
  if [ "$(id -u)" -eq 0 ]; then
    sudo -u "$user" -- "$@"
  else
    "$@"
  fi
}

if [ "$dry_run" -eq 0 ]; then
  launchctl bootout "system/${label}" 2>/dev/null || true
  launchctl bootout "gui/$(id -u "$user")/${label}" 2>/dev/null || true
fi
rm -f "${root}/Library/LaunchDaemons/${label}.plist"
as_user rm -f "${home}/Library/LaunchAgents/${label}.plist"
secret_dir="${home}/Library/Application Support/memoria-worker"
as_user rm -f "${secret_dir}/token"
# Removed only when empty: a model directory may have been put inside it.
as_user rmdir "$secret_dir" 2>/dev/null || true
echo "Removed ${label}."
