#!/usr/bin/env bash
# Install memoria-worker as a launchd daemon, for a Mac with Metal.
#
#   sudo ./scripts/install-launchd.sh --user "$USER" --token-file ./token.txt \
#     --llama-server /opt/homebrew/bin/llama-server --host 192.168.1.30 --allow-http-on-private-network
#
# sudo drops the environment, so pass the token with --token-file, or as
# `sudo MEMORIA_WORKER_TOKEN=... ./scripts/install-launchd.sh ...`.
#
# A daemon rather than a user agent: it starts at boot and keeps running with
# nobody logged in, but runs as --user, so the models, the token and the logs
# belong to that account. Metal needs no login session: llama-server run from
# launchd's System domain, with nobody at the console, offloaded every layer to
# the GPU. An agent from an earlier install of this script is stopped and its
# plist removed, so the two never fight over the port.
#
# Requires Node 26.13+ and llama-server. The worker has no runtime npm
# dependencies and runs from source. The token is written to a mode 600 file in
# a mode 700 directory, both owned by --user, and the worker reads it at startup
# through MEMORIA_WORKER_TOKEN_FILE. The plist holds the file's path, not the token.
#
# launchd does not rotate logs. The log directory is mode 700 and the daemon's
# umask makes the logs mode 600. Prune them yourself, or add a newsyslog rule.
#
# Options, with their defaults:
#   --user <name>       the account the worker runs as (required, not root)
#   --home <dir>        the user's home (default: from the directory service)
#   --node <path>       default: the node on PATH
#   --llama-server <path>  default: the llama-server on PATH
#   --model-dir <dir>   default: <home>/.cache/qmd/models
#   --log-dir <dir>     default: <home>/Library/Logs/memoria-worker
#   --host 127.0.0.1  --port 8383  --allow-http-on-private-network  --token-file <path>
#
# --dry-run --root <dir> writes the plist under <dir>, and the user's files
# under --home, and loads nothing. It works on any host, which is how this
# script's output is tested without a Mac.
set -euo pipefail

# Set before anything is created, so no file or directory is ever briefly open to others.
umask 077

label="com.memoria.worker"
host="127.0.0.1"
allow_http_on_private_network=0
port="8383"
user=""
home=""
node_bin=""
llama_server=""
model_dir=""
log_dir=""
token_file_source=""
dry_run=0
root=""

while [ $# -gt 0 ]; do
  case "$1" in
    --user) user="$2"; shift 2 ;;
    --home) home="$2"; shift 2 ;;
    --host) host="$2"; shift 2 ;;
    --allow-http-on-private-network) allow_http_on_private_network=1; shift ;;
    --port) port="$2"; shift 2 ;;
    --node) node_bin="$2"; shift 2 ;;
    --llama-server) llama_server="$2"; shift 2 ;;
    --model-dir) model_dir="$2"; shift 2 ;;
    --log-dir) log_dir="$2"; shift 2 ;;
    --token-file) token_file_source="$2"; shift 2 ;;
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
[ -n "$user" ] || fail "Pass --user, the account the worker runs as."
[ "$user" != "root" ] || fail "Run the worker as a user, not root."

if [ -z "$home" ]; then
  home="$(dscl . -read "/Users/${user}" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p')"
  [ -n "$home" ] || fail "No home directory was found for ${user}. Pass --home."
fi
model_dir="${model_dir:-${home}/.cache/qmd/models}"
log_dir="${log_dir:-${home}/Library/Logs/memoria-worker}"

if [ -z "$llama_server" ]; then
  llama_server="$(command -v llama-server || true)"
fi
[ -n "$llama_server" ] && [ -x "$llama_server" ] || fail "llama-server was not found. Pass --llama-server /path/to/llama-server."
if [ -z "$node_bin" ]; then
  node_bin="$(command -v node || true)"
fi
[ -n "$node_bin" ] && [ -x "$node_bin" ] || fail "node was not found. Pass --node /path/to/node."

token="${MEMORIA_WORKER_TOKEN:-}"
if [ -n "$token_file_source" ]; then
  [ -f "$token_file_source" ] || fail "The token file was not found at $token_file_source."
  # Command substitution drops the trailing newlines.
  token="$(cat "$token_file_source")"
fi
# Lowercased, as the worker does before it decides what is loopback.
case "$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')" in
  127.*|localhost|::1) ;;
  *)
    [ -n "$token" ] || fail "A token is required when binding $host. Pass --token-file or set MEMORIA_WORKER_TOKEN."
    # The worker refuses this bind without the opt-in, and launchd would
    # restart it every few seconds, so refuse here before writing anything.
    [ "$allow_http_on_private_network" -eq 1 ] || fail "The worker serves plain http, so its token and every text it embeds cross that link in clear. Pass --allow-http-on-private-network only if nobody else can read it: an encrypted tunnel, or a link that never leaves this machine, such as to a VM or container on it. See docs/deployment.md."
    ;;
esac
if [ -n "$token" ] && [ "${#token}" -lt 16 ]; then
  fail "The token must be at least 16 characters."
fi

# Files in the user's home are made by the user, never by root, so a link
# planted there cannot point root's writes somewhere else.
as_user() {
  if [ "$(id -u)" -eq 0 ]; then
    sudo -u "$user" -- "$@"
  else
    "$@"
  fi
}

# Written beside the target and moved into place, which also replaces a wider
# mode an earlier file had or a link planted at this name.
install_private() {
  # shellcheck disable=SC2016 # expanded by the user's shell, not this one
  as_user /bin/sh -c 'umask 077; t="$(mktemp "$1.XXXXXX")" && cat > "$t" && chmod 600 "$t" && mv -f "$t" "$1"' sh "$1"
}

xml() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

worker_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
daemons_dir="${root}/Library/LaunchDaemons"
plist="${daemons_dir}/${label}.plist"
agent_plist="${home}/Library/LaunchAgents/${label}.plist"
secret_dir="${home}/Library/Application Support/memoria-worker"
token_file="${secret_dir}/token"

as_user mkdir -p "$log_dir" "$secret_dir"
# mkdir -p leaves an existing directory's mode alone.
as_user chmod 700 "$log_dir" "$secret_dir"

token_entry=""
if [ -n "$token" ]; then
  printf '%s\n' "$token" | install_private "$token_file"
  token_entry="    <key>MEMORIA_WORKER_TOKEN_FILE</key><string>$(xml "$token_file")</string>"
else
  as_user rm -f "$token_file"
fi

path_env="$(dirname "$node_bin"):$(dirname "$llama_server"):/usr/bin:/bin:/usr/sbin:/sbin"

# Umask 63 is 077 in decimal. It applies to the worker and to the log files launchd opens for it.
# ProcessType Standard, not Background: Background throttles CPU and I/O, and
# reranking sits on the interactive search path.
mkdir -p "$daemons_dir"
temp="$(mktemp "${plist}.XXXXXX")"
cat > "$temp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>UserName</key><string>$(xml "$user")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$node_bin")</string>
    <string>$(xml "${worker_dir}/src/main.ts")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$worker_dir")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$(xml "$home")</string>
    <key>USER</key><string>$(xml "$user")</string>
    <key>PATH</key><string>$(xml "$path_env")</string>
    <key>MEMORIA_WORKER_HOST</key><string>$(xml "$host")</string>
    <key>MEMORIA_WORKER_ALLOW_HTTP_ON_PRIVATE_NETWORK</key><string>$allow_http_on_private_network</string>
    <key>MEMORIA_WORKER_PORT</key><string>$(xml "$port")</string>
    <key>MEMORIA_WORKER_LLAMA_SERVER</key><string>$(xml "$llama_server")</string>
    <key>MEMORIA_WORKER_MODEL_DIR</key><string>$(xml "$model_dir")</string>
${token_entry}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ExitTimeOut</key><integer>15</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$(xml "${log_dir}/memoria-worker.out.log")</string>
  <key>StandardErrorPath</key><string>$(xml "${log_dir}/memoria-worker.err.log")</string>
</dict>
</plist>
PLIST
# The plist holds no secret, and launchd refuses a daemon's plist that anyone but root can write.
chmod 644 "$temp"
mv -f "$temp" "$plist"

# An agent from an earlier install would hold the port whenever its user logs in.
as_user rm -f "$agent_plist"

if [ "$dry_run" -eq 1 ]; then
  echo "Dry run: wrote ${plist} and loaded nothing."
  exit 0
fi

chown root:wheel "$plist"
uid="$(id -u "$user")"
launchctl bootout "gui/${uid}/${label}" 2>/dev/null || true
launchctl bootout "system/${label}" 2>/dev/null || true
launchctl bootstrap system "$plist"
echo "Loaded ${label} as ${user} on http://${host}:${port} (logs: ${log_dir})"
echo "Check it with: npm run smoke, with MEMORIA_WORKER_URL and MEMORIA_WORKER_TOKEN set"
