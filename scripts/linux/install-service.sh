#!/usr/bin/env bash
set -euo pipefail

# KestrelDock Managed Background Service Helper for Linux & macOS (P26.8.2)
# Supports:
#   - Linux systemd --user (default, no sudo required)
#   - Linux systemd --system (/etc/systemd/system/, requires root)
#   - macOS LaunchAgents ($HOME/Library/LaunchAgents/com.kestreldock.serve.plist)
#
# Usage:
#   bash scripts/linux/install-service.sh install [--host <ip>] [--port 8790] [--node-id <id>]
#   bash scripts/linux/install-service.sh migrate-managed [--install-root <dir>]
#   bash scripts/linux/install-service.sh start | stop | status | uninstall

ACTION=""
INSTALL_ROOT="${KDK_INSTALL_ROOT:-}"
BIN_DIR="${KDK_BIN_DIR:-}"
BIND_HOST=""
PORT="8790"
NODE_ID=""
PROFILE=""
ALLOW_WORKSPACES=()
SYSTEM_MODE=0
SERVICE_NAME=""
SOURCE_DIR=""
OPS_SSH_PUBKEY="${KDK_OPS_SSH_PUBKEY:-}"
OPS_SSH_HUB_IP="${KDK_OPS_SSH_HUB_IP:-}"
DRY_RUN=0

log()  { printf '[kdk-service] %s\n' "$*"; }
warn() { printf '[kdk-service] WARN: %s\n' "$*" >&2; }
die()  { printf '[kdk-service] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
KestrelDock Managed Service Helper for Linux & macOS

Usage:
  install-service.sh <action> [options]

Actions:
  install          Configure and start managed gateway service using run-kdk-serve.sh
  migrate-managed  Migrate an existing global/local npm KestrelDock install into the managed
                   releases/ + active-release.json + Watchdog layout and start the service
  start            Remove .stop-serve flag and start the managed service
  stop             Write .stop-serve flag and stop the managed service
  status           Show service state, active-release.json pointer, and /health deployment_runtime
  uninstall        Stop, disable, and remove the managed service unit/LaunchAgent

Options:
  --install-root <dir>      Managed release root (default: $HOME/.local/share/kestreldock,
                            or /opt/kestreldock when root / --system)
  --bin-dir <dir>           CLI shim directory for migrate-managed (default: $HOME/.local/bin
                            or /usr/local/bin for root)
  --host <ip>               Gateway bind host (default: auto-detected Tailscale IPv4 or 127.0.0.1)
  --port <1..65535>         Gateway bind port (default: 8790)
  --node-id <id>            Explicit node ID passed to `kdk serve`
  --profile <name>          KestrelDock profile passed to `kdk serve`
  --allow-workspace <dir>   Allowed workspace path (repeatable)
  --system                  (Linux) Use system systemd (/etc/systemd/system/kdk.service; requires root)
  --service-name <name>     Override systemd unit or LaunchAgent label
  --source-dir <dir>        (migrate-managed) Explicit existing kestreldock package directory
  --ops-ssh-pubkey <key>    (optional) Authorize Hub dedicated ops_ssh public key in authorized_keys
  --ops-ssh-hub-ip <ip>     (with --ops-ssh-pubkey) Restrict ops_ssh key to this Hub IP (from="<ip>")
  --dry-run                 Print planned actions without modifying files or services
  -h, --help                Show this help message
EOF
}

if [[ $# -eq 0 ]]; then
  usage
  exit 1
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    install|migrate-managed|start|stop|status|uninstall)
      if [[ -n "$ACTION" ]]; then
        die "Multiple actions specified: '${ACTION}' and '$1'"
      fi
      ACTION="$1"
      shift
      ;;
    --action)
      [[ $# -ge 2 ]] || die "--action requires a value"
      ACTION="$2"
      shift 2
      ;;
    --install-root)
      [[ $# -ge 2 ]] || die "--install-root requires a value"
      INSTALL_ROOT="$2"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || die "--bin-dir requires a value"
      BIN_DIR="$2"
      shift 2
      ;;
    --host)
      [[ $# -ge 2 ]] || die "--host requires a value"
      BIND_HOST="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a value"
      PORT="$2"
      shift 2
      ;;
    --node-id)
      [[ $# -ge 2 ]] || die "--node-id requires a value"
      NODE_ID="$2"
      shift 2
      ;;
    --profile)
      [[ $# -ge 2 ]] || die "--profile requires a value"
      PROFILE="$2"
      shift 2
      ;;
    --allow-workspace)
      [[ $# -ge 2 ]] || die "--allow-workspace requires a value"
      ALLOW_WORKSPACES+=("$2")
      shift 2
      ;;
    --system)
      SYSTEM_MODE=1
      shift
      ;;
    --service-name)
      [[ $# -ge 2 ]] || die "--service-name requires a value"
      SERVICE_NAME="$2"
      shift 2
      ;;
    --source-dir)
      [[ $# -ge 2 ]] || die "--source-dir requires a value"
      SOURCE_DIR="$2"
      shift 2
      ;;
    --ops-ssh-pubkey)
      [[ $# -ge 2 ]] || die "--ops-ssh-pubkey requires a value"
      OPS_SSH_PUBKEY="$2"
      shift 2
      ;;
    --ops-ssh-hub-ip)
      [[ $# -ge 2 ]] || die "--ops-ssh-hub-ip requires a value"
      OPS_SSH_HUB_IP="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1 (use --help for usage)"
      ;;
  esac
done

case "$ACTION" in
  install|migrate-managed|start|stop|status|uninstall) ;;
  *) die "Valid action required: install | migrate-managed | start | stop | status | uninstall" ;;
esac

if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  die "Invalid --port '${PORT}' (must be an integer between 1 and 65535)"
fi

RAW_OS="$(uname -s)"
case "$RAW_OS" in
  Linux)  OS="linux" ;;
  Darwin) OS="macos" ;;
  *)      die "Unsupported OS: ${RAW_OS} (use scripts/windows/install-service.ps1 on Windows)" ;;
esac

if [[ "$OS" == "macos" && "$SYSTEM_MODE" -eq 1 ]]; then
  die "--system is only supported on Linux systemd hosts (macOS uses LaunchAgents)."
fi

if [[ "$SYSTEM_MODE" -eq 1 && "$DRY_RUN" -eq 0 && "${EUID:-$(id -u)}" -ne 0 ]]; then
  die "--system requires root privileges (re-run with sudo)."
fi

if [[ -z "$INSTALL_ROOT" ]]; then
  if [[ "$SYSTEM_MODE" -eq 1 || "${EUID:-$(id -u)}" -eq 0 ]]; then
    INSTALL_ROOT="/opt/kestreldock"
  else
    INSTALL_ROOT="${HOME}/.local/share/kestreldock"
  fi
fi
INSTALL_ROOT="${INSTALL_ROOT%/}"

if [[ -z "$BIN_DIR" ]]; then
  if [[ "$SYSTEM_MODE" -eq 1 || "${EUID:-$(id -u)}" -eq 0 ]]; then
    BIN_DIR="/usr/local/bin"
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
fi
BIN_DIR="${BIN_DIR%/}"

if [[ -z "$SERVICE_NAME" ]]; then
  if [[ "$OS" == "macos" ]]; then
    SERVICE_NAME="com.kestreldock.serve"
  elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
    SERVICE_NAME="kdk.service"
  else
    SERVICE_NAME="kdk-serve.service"
  fi
fi

if [[ "$OS" == "macos" ]]; then
  UNIT_PATH="${HOME}/Library/LaunchAgents/${SERVICE_NAME}.plist"
elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
  UNIT_PATH="/etc/systemd/system/${SERVICE_NAME}"
else
  UNIT_PATH="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/${SERVICE_NAME}"
fi

detect_tailscale_ipv4() {
  if command -v tailscale >/dev/null 2>&1; then
    local ip
    ip="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}$ ]]; then
      printf '%s' "$ip"
      return 0
    fi
  fi
  return 1
}

if [[ -z "$BIND_HOST" ]]; then
  BIND_HOST="$(detect_tailscale_ipv4 || printf '127.0.0.1')"
fi

resolve_node_bin() {
  local found
  found="$(command -v node 2>/dev/null || true)"
  if [[ -n "$found" && -x "$found" ]]; then
    printf '%s' "$found"
    return 0
  fi
  local c
  for c in "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$c" ]]; then
      printf '%s' "$c"
      return 0
    fi
  done
  return 1
}

check_ssh_symlink_unit_guard() {
  if [[ -f "$UNIT_PATH" ]]; then
    if grep -qE '/current(/|[[:space:]]|$)' "$UNIT_PATH" 2>/dev/null; then
      die "Refusing to silently overwrite existing SSH symlink-managed unit '${UNIT_PATH}' (references '/current'). Back up or retire the legacy SSH unit first, or pass a separate --service-name / --install-root."
    fi
  fi
  if [[ -L "${INSTALL_ROOT}/current" ]]; then
    die "Refusing to silently overwrite SSH symlink layout at '${INSTALL_ROOT}/current'. Remove/archive the symlink layout first or choose a separate --install-root."
  fi
}

build_serve_args() {
  SERVE_ARGS=("--host" "$BIND_HOST" "--port" "$PORT")
  [[ -n "$NODE_ID" ]] && SERVE_ARGS+=("--node-id" "$NODE_ID")
  [[ -n "$PROFILE" ]] && SERVE_ARGS+=("--profile" "$PROFILE")
  local ws
  for ws in ${ALLOW_WORKSPACES[@]+"${ALLOW_WORKSPACES[@]}"}; do
    [[ -n "$ws" ]] && SERVE_ARGS+=("--allow-workspace" "$ws")
  done
}

shell_escape_systemd() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "$s"
}

ensure_watchdog_present() {
  local watchdog="${INSTALL_ROOT}/run-kdk-serve.sh"
  if [[ -x "$watchdog" ]]; then
    return 0
  fi
  local node_bin
  node_bin="$(resolve_node_bin || die 'node executable not found on PATH')"
  cat > "$watchdog" <<EOF
#!/usr/bin/env bash
set -uo pipefail
INSTALL_ROOT="\${KDK_INSTALL_ROOT:-${INSTALL_ROOT}}"
NODE_BIN="\${KDK_NODE_BIN:-${node_bin}}"
LOGS_DIR="\${INSTALL_ROOT}/logs"
STOP_FLAG="\${INSTALL_ROOT}/.stop-serve"
SWITCH_DELAY="\${KDK_WATCHDOG_SWITCH_DELAY_SEC:-1}"
CRASH_DELAY="\${KDK_WATCHDOG_CRASH_DELAY_SEC:-2}"
RAPID_BACKOFF_DELAY="\${KDK_WATCHDOG_RAPID_BACKOFF_SEC:-15}"
mkdir -p "\$LOGS_DIR"
rm -f "\$STOP_FLAG"
STOP_REQUESTED=0
CHILD_PID=""
forward_signal() {
  STOP_REQUESTED=1
  if [[ -n "\$CHILD_PID" ]] && kill -0 "\$CHILD_PID" 2>/dev/null; then
    kill -"\$1" "\$CHILD_PID" 2>/dev/null || true
    wait "\$CHILD_PID" 2>/dev/null || true
  fi
  exit 0
}
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT
select_launch_release() {
  "\$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const root = process.argv[1];
    const ptrPath = path.join(root, "active-release.json");
    const safeRe = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/;
    function isSafe(v) { return typeof v === "string" && safeRe.test(v) && !v.includes(".."); }
    function saveAtomic(obj) {
      const tmp = path.join(root, "active-release.json." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, ptrPath);
    }
    const ptr = JSON.parse(fs.readFileSync(ptrPath, "utf8").replace(/^\uFEFF/, ""));
    if (!isSafe(ptr.active)) throw new Error("Invalid active release");
    const now = new Date().toISOString();
    const maxAttempts = (typeof ptr.max_pending_attempts === "number" && ptr.max_pending_attempts >= 1) ? ptr.max_pending_attempts : 2;
    const attempts = (typeof ptr.pending_attempts === "number" && ptr.pending_attempts >= 0) ? ptr.pending_attempts : 0;
    if (ptr.pending) {
      const pendingValid = isSafe(ptr.pending);
      const pendingEntry = pendingValid ? path.join(root, "releases", ptr.pending, "dist", "dispatcher", "cli", "index.js") : "";
      const missingEntry = !pendingValid || !fs.existsSync(pendingEntry);
      if (attempts >= maxAttempts || missingEntry) {
        const failedPending = String(ptr.pending);
        ptr.pending = null;
        ptr.pending_attempts = 0;
        ptr.last_switch_status = "rolled_back";
        ptr.last_switch_reason = (missingEntry ? "pending_entrypoint_missing:" : "watchdog_auto_rollback:") + failedPending;
        ptr.last_switch_at = now;
        ptr.updated_at = now;
        saveAtomic(ptr);
      } else {
        ptr.pending_attempts = attempts + 1;
        ptr.updated_at = now;
        saveAtomic(ptr);
        process.stdout.write(ptr.pending + "\n");
        process.exit(0);
      }
    }
    process.stdout.write(ptr.active + "\n");
  ' "\$INSTALL_ROOT"
}
if [[ "\$#" -gt 0 && "\$1" == "serve" ]]; then
  shift
fi
SERVE_ARGS=("\$@")
RAPID_FAILURES=0
while [[ "\$STOP_REQUESTED" -eq 0 && ! -f "\$STOP_FLAG" ]]; do
  TARGET_RELEASE="\$(select_launch_release)" || exit 1
  TARGET_DIR="\${INSTALL_ROOT}/releases/\${TARGET_RELEASE}"
  TARGET_CLI="\${TARGET_DIR}/dist/dispatcher/cli/index.js"
  START_TS="\$(date +%s)"
  (
    cd "\$TARGET_DIR"
    export KDK_INSTALL_ROOT="\$INSTALL_ROOT"
    export KDK_RELEASE_DIR="\$TARGET_RELEASE"
    exec "\$NODE_BIN" "\$TARGET_CLI" serve \${SERVE_ARGS[@]+"\${SERVE_ARGS[@]}"}
  ) &
  CHILD_PID="\$!"
  set +e
  wait "\$CHILD_PID"
  EXIT_CODE=\$?
  set -e
  CHILD_PID=""
  END_TS="\$(date +%s)"
  ELAPSED=\$(( END_TS - START_TS ))
  if [[ "\$STOP_REQUESTED" -eq 1 || -f "\$STOP_FLAG" || "\$EXIT_CODE" -eq 0 ]]; then break; fi
  if [[ "\$EXIT_CODE" -eq 42 ]]; then RAPID_FAILURES=0; sleep "\$SWITCH_DELAY"; continue; fi
  if (( ELAPSED < 5 )); then RAPID_FAILURES=\$(( RAPID_FAILURES + 1 )); else RAPID_FAILURES=0; fi
  DELAY="\$CRASH_DELAY"; (( RAPID_FAILURES >= 5 )) && DELAY="\$RAPID_BACKOFF_DELAY"
  sleep "\$DELAY"
done
EOF
  chmod 0755 "$watchdog"
}

write_systemd_unit() {
  local node_bin node_dir path_env exec_line
  node_bin="$(resolve_node_bin || printf '/usr/bin/node')"
  node_dir="$(dirname "$node_bin")"
  path_env="${node_dir}:${BIN_DIR}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  build_serve_args
  exec_line="$(shell_escape_systemd "${INSTALL_ROOT}/run-kdk-serve.sh")"
  local a
  for a in "${SERVE_ARGS[@]}"; do
    exec_line+=" $(shell_escape_systemd "$a")"
  done

  local wanted_by="default.target"
  [[ "$SYSTEM_MODE" -eq 1 ]] && wanted_by="multi-user.target"

  local unit_content
  unit_content="[Unit]
Description=KestrelDock Managed Compute Node Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=\"KDK_INSTALL_ROOT=${INSTALL_ROOT}\"
Environment=\"PATH=${path_env}\"
ExecStart=${exec_line}
Restart=on-failure
RestartSec=3s
TimeoutStopSec=30s

[Install]
WantedBy=${wanted_by}
"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would write systemd unit: ${UNIT_PATH}"
    log "[dry-run] ExecStart=${exec_line}"
    log "[dry-run] Environment KDK_INSTALL_ROOT=${INSTALL_ROOT}"
    return 0
  fi

  mkdir -p "$(dirname "$UNIT_PATH")" "${INSTALL_ROOT}/logs"
  rm -f "${INSTALL_ROOT}/.stop-serve"
  printf '%s' "$unit_content" > "$UNIT_PATH"

  if [[ "$SYSTEM_MODE" -eq 1 ]]; then
    systemctl daemon-reload
    systemctl enable --now "$SERVICE_NAME"
  else
    systemctl --user daemon-reload
    systemctl --user enable --now "$SERVICE_NAME"
  fi
  log "Installed and started ${SERVICE_NAME} (${UNIT_PATH}) bound to http://${BIND_HOST}:${PORT}"
}

write_launchd_plist() {
  local node_bin node_dir path_env
  node_bin="$(resolve_node_bin || printf '/usr/local/bin/node')"
  node_dir="$(dirname "$node_bin")"
  path_env="${node_dir}:${BIN_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

  build_serve_args
  local args_xml="    <string>$(xml_escape "${INSTALL_ROOT}/run-kdk-serve.sh")</string>"
  local a
  for a in "${SERVE_ARGS[@]}"; do
    args_xml+=$'\n'"    <string>$(xml_escape "$a")</string>"
  done

  local plist_content="<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$SERVICE_NAME")</string>
  <key>ProgramArguments</key>
  <array>
${args_xml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KDK_INSTALL_ROOT</key>
    <string>$(xml_escape "$INSTALL_ROOT")</string>
    <key>PATH</key>
    <string>$(xml_escape "$path_env")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${INSTALL_ROOT}/logs/kdk-serve.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${INSTALL_ROOT}/logs/kdk-serve.err.log")</string>
</dict>
</plist>
"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would write LaunchAgent plist: ${UNIT_PATH}"
    log "[dry-run] Launcher: ${INSTALL_ROOT}/run-kdk-serve.sh ${SERVE_ARGS[*]}"
    return 0
  fi

  mkdir -p "$(dirname "$UNIT_PATH")" "${INSTALL_ROOT}/logs"
  rm -f "${INSTALL_ROOT}/.stop-serve"
  printf '%s' "$plist_content" > "$UNIT_PATH"
  launchctl bootout "gui/$(id -u)" "$UNIT_PATH" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$UNIT_PATH"
  launchctl kickstart -k "gui/$(id -u)/${SERVICE_NAME}" 2>/dev/null || true
  log "Installed and started LaunchAgent ${SERVICE_NAME} (${UNIT_PATH}) bound to http://${BIND_HOST}:${PORT}"
}

locate_legacy_package_root() {
  if [[ -n "$SOURCE_DIR" ]]; then
    [[ -f "${SOURCE_DIR}/package.json" ]] || die "--source-dir missing package.json: ${SOURCE_DIR}"
    printf '%s' "$SOURCE_DIR"
    return 0
  fi
  local candidates=()
  if command -v npm >/dev/null 2>&1; then
    local gr
    gr="$(npm root -g 2>/dev/null || true)"
    [[ -n "$gr" ]] && candidates+=("${gr}/kestreldock")
  fi
  candidates+=(
    "$HOME/.local/lib/node_modules/kestreldock"
    "/opt/homebrew/lib/node_modules/kestreldock"
    "/usr/local/lib/node_modules/kestreldock"
  )
  local c
  for c in "${candidates[@]}"; do
    if [[ -f "${c}/package.json" && -f "${c}/dist/dispatcher/cli/index.js" ]]; then
      printf '%s' "$c"
      return 0
    fi
  done
  return 1
}

configure_optional_ops_ssh() {
  if [[ -z "$OPS_SSH_PUBKEY" ]]; then
    return 0
  fi
  [[ -n "$OPS_SSH_HUB_IP" ]] || die "--ops-ssh-pubkey requires --ops-ssh-hub-ip <hub-ip> (or KDK_OPS_SSH_HUB_IP)"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would authorize Hub ops_ssh pubkey in ~/.ssh/authorized_keys (restrict,from=\"${OPS_SSH_HUB_IP}\")"
    return 0
  fi
  local script_dir helper
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  helper="${script_dir}/setup-ops-ssh.sh"
  if [[ -x "$helper" || -f "$helper" ]]; then
    bash "$helper" install-node --pubkey "$OPS_SSH_PUBKEY" --hub-ip "$OPS_SSH_HUB_IP"
  else
    local key_body entry
    key_body="$(printf '%s' "$OPS_SSH_PUBKEY" | awk '{print $2}')"
    entry="restrict,from=\"${OPS_SSH_HUB_IP}\" ${OPS_SSH_PUBKEY}"
    mkdir -p "${HOME}/.ssh" && chmod 700 "${HOME}/.ssh"
    touch "${HOME}/.ssh/authorized_keys" && chmod 600 "${HOME}/.ssh/authorized_keys"
    if ! grep -Fq "$key_body" "${HOME}/.ssh/authorized_keys" 2>/dev/null; then
      printf '%s\n' "$entry" >> "${HOME}/.ssh/authorized_keys"
      log "Authorized Hub ops_ssh pubkey in ${HOME}/.ssh/authorized_keys (from=${OPS_SSH_HUB_IP})"
    fi
  fi
}

do_install() {
  check_ssh_symlink_unit_guard
  if [[ "$DRY_RUN" -eq 0 ]]; then
    [[ -f "${INSTALL_ROOT}/active-release.json" ]] || die "Missing '${INSTALL_ROOT}/active-release.json'. Run scripts/install.sh first or use 'migrate-managed'."
    ensure_watchdog_present
  fi
  if [[ "$OS" == "macos" ]]; then
    write_launchd_plist
  else
    write_systemd_unit
  fi
  configure_optional_ops_ssh
}

do_migrate_managed() {
  check_ssh_symlink_unit_guard
  local node_bin
  node_bin="$(resolve_node_bin || die 'node executable not found on PATH')"

  if [[ -f "${INSTALL_ROOT}/active-release.json" ]]; then
    log "Existing active-release.json found at ${INSTALL_ROOT}/active-release.json; reusing managed layout."
    do_install
    return 0
  fi

  local pkg_root
  pkg_root="$(locate_legacy_package_root || die 'Could not locate an existing global kestreldock package to migrate. Pass --source-dir <dir> or run scripts/install.sh.')"
  local pkg_ver
  pkg_ver="$("$node_bin" -e "const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(p.version||'');" "${pkg_root}/package.json")"
  [[ "$pkg_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._-]{1,38})?$ ]] || die "Invalid kestreldock package version '${pkg_ver}' in ${pkg_root}/package.json"

  local release_dir_name="v${pkg_ver}-migrated"
  local target_dir="${INSTALL_ROOT}/releases/${release_dir_name}"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would migrate package '${pkg_root}' (v${pkg_ver}) -> '${target_dir}'"
    log "[dry-run] Would write atomic pointer: ${INSTALL_ROOT}/active-release.json (active=${release_dir_name})"
    log "[dry-run] Would write Watchdog launcher: ${INSTALL_ROOT}/run-kdk-serve.sh"
    do_install
    return 0
  fi

  mkdir -p "${INSTALL_ROOT}/releases" "${INSTALL_ROOT}/logs"
  if [[ ! -d "$target_dir" ]]; then
    local tmp_copy="${INSTALL_ROOT}/releases/.migrate-${release_dir_name}-$$"
    rm -rf "$tmp_copy"
    cp -RL "$pkg_root" "$tmp_copy"
    mv "$tmp_copy" "$target_dir"
  fi

  "$node_bin" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const root = process.argv[1];
    const rel = process.argv[2];
    const now = new Date().toISOString();
    const ptr = {
      schema_version: 1,
      active: rel,
      pending: null,
      pending_attempts: 0,
      max_pending_attempts: 2,
      previous: null,
      updated_at: now,
      last_switch_status: "none",
      last_switch_reason: null,
      last_switch_at: null,
    };
    const tmp = path.join(root, "active-release.json." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, path.join(root, "active-release.json"));
  ' "$INSTALL_ROOT" "$release_dir_name"

  ensure_watchdog_present
  do_install
}

do_start() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would remove ${INSTALL_ROOT}/.stop-serve and start ${SERVICE_NAME}"
    return 0
  fi
  rm -f "${INSTALL_ROOT}/.stop-serve"
  if [[ "$OS" == "macos" ]]; then
    launchctl kickstart -k "gui/$(id -u)/${SERVICE_NAME}"
  elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
    systemctl start "$SERVICE_NAME"
  else
    systemctl --user start "$SERVICE_NAME"
  fi
  log "Started ${SERVICE_NAME}."
}

do_stop() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would create ${INSTALL_ROOT}/.stop-serve and stop ${SERVICE_NAME}"
    return 0
  fi
  mkdir -p "$INSTALL_ROOT"
  date -u +"%Y-%m-%dT%H:%M:%SZ" > "${INSTALL_ROOT}/.stop-serve"
  if [[ "$OS" == "macos" ]]; then
    launchctl bootout "gui/$(id -u)" "$UNIT_PATH" 2>/dev/null || true
  elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
    systemctl stop "$SERVICE_NAME" || true
  else
    systemctl --user stop "$SERVICE_NAME" || true
  fi
  log "Stopped ${SERVICE_NAME}."
}

do_status() {
  log "Service: ${SERVICE_NAME} (${UNIT_PATH})"
  log "Install Root: ${INSTALL_ROOT}"
  if [[ -f "${INSTALL_ROOT}/active-release.json" ]]; then
    log "Pointer (${INSTALL_ROOT}/active-release.json):"
    cat "${INSTALL_ROOT}/active-release.json"
  else
    log "Pointer: NOT FOUND (${INSTALL_ROOT}/active-release.json)"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would query service manager and http://${BIND_HOST}:${PORT}/health"
    return 0
  fi

  if [[ "$OS" == "macos" ]]; then
    if launchctl list 2>/dev/null | grep -q "$SERVICE_NAME"; then
      log "LaunchAgent: LOADED"
    else
      log "LaunchAgent: NOT LOADED"
    fi
  elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
    systemctl is-active "$SERVICE_NAME" 2>/dev/null && log "systemd (system): ACTIVE" || log "systemd (system): INACTIVE"
  else
    systemctl --user is-active "$SERVICE_NAME" 2>/dev/null && log "systemd (user): ACTIVE" || log "systemd (user): INACTIVE"
  fi

  if command -v curl >/dev/null 2>&1; then
    local health_url="http://${BIND_HOST}:${PORT}/health"
    local health_json
    if health_json="$(curl -fsS --max-time 3 "$health_url" 2>/dev/null)"; then
      local node_bin
      node_bin="$(resolve_node_bin || true)"
      if [[ -n "$node_bin" ]]; then
        "$node_bin" -e '
          const h = JSON.parse(process.argv[1]);
          const dr = h.deployment_runtime || {};
          console.log("[kdk-service] Gateway Health: OK (version=" + (h.version || "?") + ", node_id=" + (h.node_id || "?") + ", managed=" + Boolean(dr.managed) + ", active_release=" + (dr.active_release || "none") + ", last_switch_status=" + (dr.last_switch_status || "none") + ")");
        ' "$health_json"
      else
        log "Gateway Health (${health_url}): ${health_json}"
      fi
    else
      log "Gateway Health (${health_url}): UNREACHABLE"
    fi
  fi
}

do_uninstall() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would stop, disable, and remove ${UNIT_PATH}"
    return 0
  fi
  do_stop
  if [[ "$OS" == "macos" ]]; then
    rm -f "$UNIT_PATH"
  elif [[ "$SYSTEM_MODE" -eq 1 ]]; then
    systemctl disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$UNIT_PATH"
    systemctl daemon-reload || true
  else
    systemctl --user disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$UNIT_PATH"
    systemctl --user daemon-reload || true
  fi
  rm -f "${INSTALL_ROOT}/.stop-serve"
  log "Uninstalled ${SERVICE_NAME}."
}

case "$ACTION" in
  install)         do_install ;;
  migrate-managed) do_migrate_managed ;;
  start)           do_start ;;
  stop)            do_stop ;;
  status)          do_status ;;
  uninstall)       do_uninstall ;;
esac
