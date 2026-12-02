#!/usr/bin/env bash
# Run Memoria's Colima VM at boot, as a launchd daemon, for a Mac that hosts the
# API and the sidecar. See README.md beside this script.
#
#   sudo ./deploy/macos/install-colima-daemon.sh --user "$USER"
#
# A daemon rather than a user agent: it starts at boot with nobody logged in,
# but runs as --user, so the VM and its files belong to that account. The VM is
# its own Colima profile, kept apart from any other on this Mac, and launchd
# supervises it: --foreground keeps colima attached, and stopping the daemon
# shuts the VM down.
#
# Options, with their defaults:
#   --profile memoria   --cpus 4   --memory 8 (GiB)   --disk 100 (GiB)
#   --colima <path>     the colima binary (default: the one on PATH)
#   --home <dir>        the user's home (default: from the directory service)
#   --log-dir <dir>     default: <home>/Library/Logs/memoria-colima
#
# --dry-run --root <dir> writes the plist under <dir> and loads nothing. It
# works on any host, which is how this script's output is tested without a Mac.
set -euo pipefail

profile="memoria"
cpus="4"
memory="8"
disk="100"
user=""
home=""
colima=""
log_dir=""
dry_run=0
root=""

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) profile="$2"; shift 2 ;;
    --cpus) cpus="$2"; shift 2 ;;
    --memory) memory="$2"; shift 2 ;;
    --disk) disk="$2"; shift 2 ;;
    --user) user="$2"; shift 2 ;;
    --home) home="$2"; shift 2 ;;
    --colima) colima="$2"; shift 2 ;;
    --log-dir) log_dir="$2"; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    --root) root="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

fail() { echo "$1" >&2; exit 1; }

if [ "$dry_run" -eq 0 ]; then
  [ "$(uname -s)" = "Darwin" ] || fail "This script is for macOS."
  [ "$(id -u)" -eq 0 ] || fail "Run it with sudo: a launchd daemon is installed by root."
fi
[ -n "$user" ] || fail "Pass --user, the account the VM runs as."
[ "$user" != "root" ] || fail "Run the VM as a user, not root."
case "$profile" in
  default) fail "The default profile is not Memoria's. Pass another --profile." ;;
  ''|*[!A-Za-z0-9._-]*) fail "The profile name may hold only letters, digits, '.', '_' and '-'." ;;
esac
for n in "$cpus" "$memory" "$disk"; do
  case "$n" in ''|*[!0-9]*|0) fail "--cpus, --memory and --disk take whole numbers above 0." ;; esac
done

if [ -z "$home" ]; then
  home="$(dscl . -read "/Users/${user}" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p')"
  [ -n "$home" ] || fail "No home directory was found for ${user}. Pass --home."
fi
if [ -z "$colima" ]; then
  colima="$(command -v colima || true)"
fi
[ -n "$colima" ] && [ -x "$colima" ] || fail "colima was not found. Pass --colima /path/to/colima."
colima_dir="$(cd "$(dirname "$colima")" && pwd)"
log_dir="${log_dir:-${home}/Library/Logs/memoria-colima}"

label="com.memoria.colima"
daemons_dir="${root}/Library/LaunchDaemons"
plist="${daemons_dir}/${label}.plist"

xml() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

mkdir -p "$daemons_dir"
temp="$(mktemp "${plist}.XXXXXX")"
# ExitTimeOut leaves the VM time to shut down cleanly before launchd kills it.
cat > "$temp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>UserName</key><string>$(xml "$user")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$colima")</string>
    <string>start</string>
    <string>$(xml "$profile")</string>
    <string>--foreground</string>
    <string>--vm-type</string><string>vz</string>
    <string>--mount-type</string><string>virtiofs</string>
    <string>--cpus</string><string>${cpus}</string>
    <string>--memory</string><string>${memory}</string>
    <string>--disk</string><string>${disk}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$(xml "$home")</string>
    <key>USER</key><string>$(xml "$user")</string>
    <key>PATH</key><string>$(xml "$colima_dir"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key><string>$(xml "$home")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>90</integer>
  <key>StandardOutPath</key><string>$(xml "${log_dir}/colima.log")</string>
  <key>StandardErrorPath</key><string>$(xml "${log_dir}/colima.log")</string>
</dict>
</plist>
PLIST
chmod 644 "$temp"
mv -f "$temp" "$plist"

if [ "$dry_run" -eq 1 ]; then
  echo "Dry run: wrote ${plist} and loaded nothing."
  exit 0
fi

# launchd refuses a daemon's plist unless root owns it and only root can write it.
chown root:wheel "$plist"
mkdir -p "$log_dir"
chown "$user" "$log_dir"
chmod 700 "$log_dir"
launchctl bootout "system/${label}" 2>/dev/null || true
launchctl bootstrap system "$plist"
echo "Loaded ${label}: Colima profile ${profile} (${cpus} CPUs, ${memory} GiB, ${disk} GiB disk), logs in ${log_dir}"
echo "Its Docker socket: unix://${home}/.colima/${profile}/docker.sock"
