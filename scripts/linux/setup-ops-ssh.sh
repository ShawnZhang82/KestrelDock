#!/usr/bin/env bash
set -euo pipefail

# KestrelDock Dedicated Ops SSH Allowlist Helper (P58)
# Automates Hub-owned SSH keypair setup, node authorized_keys allowlisting
# (`restrict,from="<hub-ip>"`), pinned known_hosts verification, and Hub
# `nodes.yaml` `ops_ssh` binding without exposing keys or sudo passwords to AI.
#
# Subcommands:
#   init-hub    [--key-file <path>]
#               Generate Hub dedicated ed25519 keypair if missing and print pubkey.
#   install-node --pubkey <ssh-pubkey> --hub-ip <ip> [--user <unix-user>]
#               Idempotently add Hub pubkey with `restrict,from="<hub-ip>"` on a node.
#   enroll-hub  --node-id <id> --host <ip-or-host> [--port 22] [--user ubuntu]
#               [--key-file <path>] [--known-hosts <path>] [--nodes-file <path>]
#               [--hub-ip <ip>] [--bootstrap-ssh <ssh-target>]
#               Optionally push Hub pubkey via existing bootstrap SSH, pin host key
#               into known_hosts, write `ops_ssh` into Hub nodes.yaml, and verify.

ACTION="${1:-}"
if [[ -z "$ACTION" || "$ACTION" == "-h" || "$ACTION" == "--help" ]]; then
  cat <<'EOF'
KestrelDock Ops SSH Allowlist Helper

Usage:
  setup-ops-ssh.sh init-hub [--key-file ~/.kestreldock/secrets/kdk-hub-ops_ed25519]
  setup-ops-ssh.sh install-node --pubkey "<ssh-ed25519 ...>" --hub-ip <hub-ip> [--user <user>]
  setup-ops-ssh.sh enroll-hub --node-id <id> --host <ip> [--port 22] [--user ubuntu] \
                              [--hub-ip <hub-ip>] [--bootstrap-ssh <target>] \
                              [--key-file <path>] [--known-hosts <path>] [--nodes-file <path>]
EOF
  exit 0
fi
shift

KEY_FILE="${HOME}/.kestreldock/secrets/kdk-hub-ops_ed25519"
KNOWN_HOSTS="${HOME}/.kestreldock/secrets/known_hosts"
NODES_FILE="${HOME}/.kestreldock/nodes.yaml"
PUBKEY="${KDK_OPS_SSH_PUBKEY:-}"
HUB_IP="${KDK_OPS_SSH_HUB_IP:-}"
NODE_ID=""
TARGET_HOST=""
TARGET_PORT="22"
TARGET_USER="$(id -un)"
BOOTSTRAP_SSH=""

log() { printf '[kdk-ops-ssh] %s\n' "$*"; }
die() { printf '[kdk-ops-ssh] ERROR: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --key-file) KEY_FILE="$2"; shift 2 ;;
    --known-hosts) KNOWN_HOSTS="$2"; shift 2 ;;
    --nodes-file) NODES_FILE="$2"; shift 2 ;;
    --pubkey) PUBKEY="$2"; shift 2 ;;
    --hub-ip) HUB_IP="$2"; shift 2 ;;
    --node-id) NODE_ID="$2"; shift 2 ;;
    --host) TARGET_HOST="$2"; shift 2 ;;
    --port) TARGET_PORT="$2"; shift 2 ;;
    --user) TARGET_USER="$2"; shift 2 ;;
    --bootstrap-ssh) BOOTSTRAP_SSH="$2"; shift 2 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

detect_hub_tailscale_ip() {
  if command -v tailscale >/dev/null 2>&1; then
    tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true
  fi
}

ensure_hub_keypair() {
  mkdir -p "$(dirname "$KEY_FILE")"
  chmod 700 "$(dirname "$KEY_FILE")"
  if [[ ! -f "$KEY_FILE" ]]; then
    ssh-keygen -t ed25519 -N "" -C "kdk-hub-ops" -f "$KEY_FILE" >/dev/null
    chmod 600 "$KEY_FILE"
    chmod 644 "${KEY_FILE}.pub"
    log "Generated dedicated Hub ops SSH keypair: ${KEY_FILE}"
  else
    chmod 600 "$KEY_FILE"
    log "Reusing existing Hub ops SSH keypair: ${KEY_FILE}"
  fi
}

install_authorized_key_local() {
  local pub="$1"
  local hub_ip="$2"
  local user_name="$3"
  [[ -n "$pub" ]] || die "--pubkey is required"
  [[ "$pub" =~ ^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa)[[:space:]]+[A-Za-z0-9+/=]+ ]] || die "Invalid SSH public key format"
  [[ -n "$hub_ip" ]] || die "--hub-ip is required (Hub Tailscale/LAN IPv4)"
  [[ "$hub_ip" =~ ^[0-9a-fA-F.:,/]+$ ]] || die "Invalid --hub-ip '${hub_ip}'"

  local home_dir
  if [[ "$user_name" == "$(id -un)" ]]; then
    home_dir="$HOME"
  else
    home_dir="$(getent passwd "$user_name" | cut -d: -f6)"
    [[ -n "$home_dir" ]] || die "Unknown local user '${user_name}'"
  fi

  local ssh_dir="${home_dir}/.ssh"
  local auth_file="${ssh_dir}/authorized_keys"
  local entry="restrict,from=\"${hub_ip}\" ${pub}"
  local key_body
  key_body="$(printf '%s' "$pub" | awk '{print $2}')"

  mkdir -p "$ssh_dir"
  chmod 700 "$ssh_dir"
  touch "$auth_file"
  chmod 600 "$auth_file"
  if [[ "$(id -u)" -eq 0 && "$user_name" != "root" ]]; then
    local user_group
    user_group="$(id -gn "$user_name" 2>/dev/null || printf '%s' "$user_name")"
    chown "${user_name}:${user_group}" "$ssh_dir" "$auth_file"
  fi

  if grep -Fq "$key_body" "$auth_file" 2>/dev/null; then
    log "Hub ops SSH pubkey already present in ${auth_file} (no-op)"
  else
    printf '%s\n' "$entry" >> "$auth_file"
    log "Added Hub ops SSH allowlist entry to ${auth_file} (from=${hub_ip})"
  fi
}

pin_known_hosts() {
  local host="$1"
  local port="$2"
  mkdir -p "$(dirname "$KNOWN_HOSTS")"
  chmod 700 "$(dirname "$KNOWN_HOSTS")"
  touch "$KNOWN_HOSTS"
  chmod 600 "$KNOWN_HOSTS"

  local scanned
  scanned="$(ssh-keyscan -T 5 -p "$port" -t ed25519 "$host" 2>/dev/null | grep -v '^#' | head -n 1 || true)"
  [[ -n "$scanned" ]] || die "ssh-keyscan failed to fetch ed25519 host key from ${host}:${port}"

  local kh_target="$host"
  if [[ "$port" != "22" ]]; then
    kh_target="[${host}]:${port}"
  fi

  # If user already has a pinned host key in ~/.ssh/known_hosts, cross-check to prevent TOFU mismatch
  if [[ -f "${HOME}/.ssh/known_hosts" ]]; then
    local existing_fp scanned_fp
    existing_fp="$(ssh-keygen -F "$kh_target" -f "${HOME}/.ssh/known_hosts" 2>/dev/null | grep 'ssh-ed25519' | awk '{print $3}' | head -n 1 || true)"
    scanned_fp="$(printf '%s' "$scanned" | awk '{print $3}')"
    if [[ -n "$existing_fp" && "$existing_fp" != "$scanned_fp" ]]; then
      die "Host key mismatch for ${kh_target}: ~/.ssh/known_hosts differs from live ssh-keyscan!"
    fi
  fi

  ssh-keygen -R "$kh_target" -f "$KNOWN_HOSTS" >/dev/null 2>&1 || true
  printf '%s\n' "$scanned" >> "$KNOWN_HOSTS"
  chmod 600 "$KNOWN_HOSTS"
  log "Pinned ed25519 host key for ${host}:${port} in ${KNOWN_HOSTS}"
}

update_nodes_yaml() {
  local node_id="$1"
  local host="$2"
  local port="$3"
  local user_name="$4"
  local key_ref="$5"
  local kh_ref="$6"
  [[ -f "$NODES_FILE" ]] || die "Hub nodes.yaml not found at ${NODES_FILE}"

  python3 - "$NODES_FILE" "$node_id" "$host" "$port" "$user_name" "$key_ref" "$kh_ref" <<'PY'
import sys, os, yaml
nodes_path, node_id, host, port, username, key_ref, kh_ref = sys.argv[1:]
with open(nodes_path, 'r', encoding='utf-8') as f:
    data = yaml.safe_load(f) or {}
nodes = data.setdefault('nodes', {})
if node_id not in nodes:
    raise SystemExit(f"Node '{node_id}' not found in {nodes_path}; register it first with `kdk node add`.")
nodes[node_id]['allow_remote_shell'] = True
nodes[node_id]['ops_ssh'] = {
    'enabled': True,
    'host': host,
    'port': int(port),
    'username': username,
    'identity_file': key_ref,
    'known_hosts_file': kh_ref,
}
tmp_path = nodes_path + '.tmp'
with open(tmp_path, 'w', encoding='utf-8') as f:
    yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True)
os.chmod(tmp_path, 0o600)
os.replace(tmp_path, nodes_path)
PY
  log "Updated ops_ssh for '${node_id}' in ${NODES_FILE}"
}

case "$ACTION" in
  init-hub)
    ensure_hub_keypair
    log "Public key (${KEY_FILE}.pub):"
    cat "${KEY_FILE}.pub"
    ;;
  install-node)
    install_authorized_key_local "$PUBKEY" "$HUB_IP" "$TARGET_USER"
    ;;
  enroll-hub)
    [[ "$NODE_ID" =~ ^[a-z][a-z0-9_-]{0,47}$ ]] || die "Invalid --node-id '${NODE_ID}'"
    [[ -n "$TARGET_HOST" && ! "$TARGET_HOST" =~ ^- && "$TARGET_HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || die "Invalid --host '${TARGET_HOST}'"
    [[ "$TARGET_PORT" =~ ^[0-9]+$ ]] && (( TARGET_PORT >= 1 && TARGET_PORT <= 65535 )) || die "Invalid --port '${TARGET_PORT}'"
    [[ "$TARGET_USER" =~ ^[A-Za-z0-9._-]+$ ]] || die "Invalid --user '${TARGET_USER}'"
    ensure_hub_keypair
    if [[ -z "$HUB_IP" ]]; then
      HUB_IP="$(detect_hub_tailscale_ip)"
    fi
    PUB_CONTENT="$(cat "${KEY_FILE}.pub")"
    if [[ -n "$BOOTSTRAP_SSH" ]]; then
      [[ -n "$HUB_IP" ]] || die "--hub-ip is required (could not auto-detect Tailscale IP)"
      KEY_BODY="$(printf '%s' "$PUB_CONTENT" | awk '{print $2}')"
      ENTRY="restrict,from=\"${HUB_IP}\" ${PUB_CONTENT}"
      log "Pushing Hub ops SSH pubkey to ${BOOTSTRAP_SSH} (restricted to from=${HUB_IP})..."
      ssh -o BatchMode=yes -o ConnectTimeout=10 "$BOOTSTRAP_SSH" \
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -Fq '${KEY_BODY}' ~/.ssh/authorized_keys || printf '%s\n' '${ENTRY}' >> ~/.ssh/authorized_keys)"
    fi
    pin_known_hosts "$TARGET_HOST" "$TARGET_PORT"

    # Store portable ~/.kestreldock/... paths when under $HOME
    KEY_REF="${KEY_FILE/#$HOME/\~}"
    KH_REF="${KNOWN_HOSTS/#$HOME/\~}"
    update_nodes_yaml "$NODE_ID" "$TARGET_HOST" "$TARGET_PORT" "$TARGET_USER" "$KEY_REF" "$KH_REF"

    log "Verifying dedicated ops_ssh login to ${TARGET_USER}@${TARGET_HOST}:${TARGET_PORT}..."
    ssh -i "$KEY_FILE" -p "$TARGET_PORT" \
      -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
      -o "UserKnownHostsFile=${KNOWN_HOSTS}" -o ConnectTimeout=10 \
      "${TARGET_USER}@${TARGET_HOST}" -- 'id'
    log "ops_ssh enrollment verified for '${NODE_ID}'."
    ;;
  *)
    die "Unknown subcommand '${ACTION}' (expected: init-hub | install-node | enroll-hub)"
    ;;
esac
