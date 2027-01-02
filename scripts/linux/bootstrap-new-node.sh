#!/usr/bin/env bash
set -euo pipefail

# KestrelDock Zero-to-One VPS Bootstrap Helper (P58)
# Provision a brand-new Linux VPS from Hub using either:
#   - auth_mode=key      (Hub dedicated SSH key pre-installed in VPS provider panel)
#   - auth_mode=password (one-time initial password via env KDK_BOOTSTRAP_PASSWORD; never in argv/logs)
#
# Steps performed:
#   1. Ensure Hub dedicated ed25519 ops_ssh keypair exists
#   2. Authenticate once (key or one-time password via Python stdlib pty) & install Hub pubkey
#   3. Install & join Tailscale (via KDK_TAILSCALE_AUTH_KEY or ~/.kestreldock/secrets/tailscale-auth-key)
#   4. Tighten Hub pubkey in authorized_keys to `restrict,from="<hub-tailscale-ip>"`
#   5. Install KestrelDock managed service (`kdk serve`) bound to the node's Tailscale IP:8790
#   6. Read node gateway master_token over SSH, pin known_hosts, register node + ops_ssh in Hub nodes.yaml
#   7. Optional: if --disable-password-auth, disable sshd PasswordAuthentication AFTER verifying key login

NODE_ID=""
HOST=""
PORT="22"
SSH_USER="root"
AUTH_MODE="key"
IDENTITY_FILE="${HOME}/.kestreldock/secrets/kdk-hub-ops_ed25519"
KNOWN_HOSTS="${HOME}/.kestreldock/secrets/known_hosts"
NODES_FILE="${HOME}/.kestreldock/nodes.yaml"
HUB_IP="${KDK_OPS_SSH_HUB_IP:-}"
ALLOW_WORKSPACE=""
TAGS="linux,vps,tailscale"
DISABLE_PASSWORD_AUTH=0
DRY_RUN=0

usage() {
  cat <<'EOF'
KestrelDock Zero-to-One VPS Bootstrap Helper

Usage:
  bootstrap-new-node.sh --node-id <id> --host <ip-or-host> [--port 22] [--user root|ubuntu] \
    [--auth-mode key|password] [--identity-file <path>] [--hub-ip <hub-ts-ip>] \
    [--allow-workspace <dir>] [--tags linux,vps] [--disable-password-auth] [--dry-run]

Secret env vars (never pass secrets via CLI flags):
  KDK_BOOTSTRAP_PASSWORD   One-time SSH password when --auth-mode password
  KDK_TAILSCALE_AUTH_KEY   Optional Tailscale auth key (or ~/.kestreldock/secrets/tailscale-auth-key)
EOF
}

log() { printf '[kdk-bootstrap] %s\n' "$*" >&2; }
die() { printf '[kdk-bootstrap] ERROR: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --node-id) NODE_ID="$2"; shift 2 ;;
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --user) SSH_USER="$2"; shift 2 ;;
    --auth-mode) AUTH_MODE="$2"; shift 2 ;;
    --identity-file) IDENTITY_FILE="$2"; shift 2 ;;
    --known-hosts) KNOWN_HOSTS="$2"; shift 2 ;;
    --nodes-file) NODES_FILE="$2"; shift 2 ;;
    --hub-ip) HUB_IP="$2"; shift 2 ;;
    --allow-workspace) ALLOW_WORKSPACE="$2"; shift 2 ;;
    --tags) TAGS="$2"; shift 2 ;;
    --disable-password-auth) DISABLE_PASSWORD_AUTH=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

[[ "$NODE_ID" =~ ^[a-z][a-z0-9_-]{0,47}$ ]] || die "Invalid --node-id '${NODE_ID}'"
[[ "$NODE_ID" != "local" && "$NODE_ID" != "auto" ]] || die "--node-id cannot be 'local' or 'auto'"
[[ -n "$HOST" && ! "$HOST" =~ ^- && "$HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || die "Invalid --host '${HOST}'"
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || die "Invalid --port '${PORT}'"
[[ "$SSH_USER" =~ ^[A-Za-z0-9._-]+$ ]] || die "Invalid --user '${SSH_USER}'"
[[ "$AUTH_MODE" == "key" || "$AUTH_MODE" == "password" ]] || die "--auth-mode must be 'key' or 'password'"
if [[ -n "$ALLOW_WORKSPACE" ]]; then
  [[ "$ALLOW_WORKSPACE" =~ ^/[A-Za-z0-9._/@+-]{1,256}$ ]] || die "Invalid --allow-workspace '${ALLOW_WORKSPACE}'"
fi
if [[ -n "$IDENTITY_FILE" ]]; then
  IDENTITY_FILE="${IDENTITY_FILE/#\~/$HOME}"
  [[ ! "$IDENTITY_FILE" =~ ^- ]] || die "Invalid --identity-file '${IDENTITY_FILE}'"
fi

if [[ -z "$HUB_IP" ]] && command -v tailscale >/dev/null 2>&1; then
  HUB_IP="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
fi
[[ -n "$HUB_IP" ]] || die "Could not detect Hub Tailscale IP; pass --hub-ip <ip>"

TS_AUTH_KEY="${KDK_TAILSCALE_AUTH_KEY:-}"
if [[ -z "$TS_AUTH_KEY" && -f "${HOME}/.kestreldock/secrets/tailscale-auth-key" ]]; then
  TS_AUTH_KEY="$(head -n 1 "${HOME}/.kestreldock/secrets/tailscale-auth-key" | tr -d '[:space:]')"
fi

HUB_OPS_KEY="${HOME}/.kestreldock/secrets/kdk-hub-ops_ed25519"
if [[ "$DRY_RUN" -eq 1 ]]; then
  python3 - "$NODE_ID" "$HOST" "$PORT" "$SSH_USER" "$AUTH_MODE" "$HUB_IP" "$DISABLE_PASSWORD_AUTH" "${TS_AUTH_KEY:+present}" <<'PY'
import json, sys
node_id, host, port, user, auth_mode, hub_ip, disable_pw, has_ts = sys.argv[1:]
print(json.dumps({
    "ok": True,
    "dry_run": True,
    "node_id": node_id,
    "target": f"{user}@{host}:{port}",
    "auth_mode": auth_mode,
    "hub_tailscale_ip": hub_ip,
    "tailscale_auth_key_configured": bool(has_ts),
    "disable_password_auth": disable_pw == "1",
    "steps": [
        "1. Ensure Hub dedicated ed25519 ops_ssh keypair",
        f"2. Authenticate via {auth_mode} and install Hub ops_ssh pubkey on {user}@{host}",
        "3. Install Tailscale and join tailnet (auto via auth key if configured)",
        f"4. Restrict Hub ops_ssh pubkey to restrict,from=\"{hub_ip}\"",
        "5. Install KestrelDock managed service (kdk serve) bound to node Tailscale IP:8790",
        "6. Pin node ed25519 host key in Hub known_hosts and register node + ops_ssh in Hub nodes.yaml",
        "7. Verify ops_ssh key login & /health" + (" (+ disable sshd PasswordAuthentication)" if disable_pw == "1" else ""),
    ],
}, ensure_ascii=False))
PY
  exit 0
fi

# Step 1: Ensure Hub dedicated ops_ssh keypair exists
mkdir -p "$(dirname "$HUB_OPS_KEY")"
chmod 700 "$(dirname "$HUB_OPS_KEY")"
if [[ ! -f "$HUB_OPS_KEY" ]]; then
  ssh-keygen -t ed25519 -N "" -C "kdk-hub-ops" -f "$HUB_OPS_KEY" >/dev/null
  chmod 600 "$HUB_OPS_KEY"
  chmod 644 "${HUB_OPS_KEY}.pub"
  log "Generated dedicated Hub ops_ssh keypair: ${HUB_OPS_KEY}"
fi
HUB_PUBKEY="$(cat "${HUB_OPS_KEY}.pub")"
HUB_KEY_BODY="$(printf '%s' "$HUB_PUBKEY" | awk '{print $2}')"

# Step 2: First-touch SSH to install Hub ops_ssh pubkey (temporarily unrestricted until Tailscale IP is up)
INSTALL_KEY_CMD="mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -Fq '${HUB_KEY_BODY}' ~/.ssh/authorized_keys || printf '%s\n' '${HUB_PUBKEY}' >> ~/.ssh/authorized_keys)"

if [[ "$AUTH_MODE" == "password" ]]; then
  [[ -n "${KDK_BOOTSTRAP_PASSWORD:-}" ]] || die "KDK_BOOTSTRAP_PASSWORD env var is required when --auth-mode password"
  log "Authenticating once with one-time password to install Hub ops_ssh pubkey on ${SSH_USER}@${HOST}:${PORT}..."
  python3 - "$HOST" "$PORT" "$SSH_USER" "$INSTALL_KEY_CMD" <<'PY'
import os, pty, select, subprocess, sys, time
host, port, user, remote_cmd = sys.argv[1:]
password = os.environ.get("KDK_BOOTSTRAP_PASSWORD", "")
if not password:
    raise SystemExit("missing KDK_BOOTSTRAP_PASSWORD")

cmd = [
    "ssh",
    "-p", port,
    "-o", "PreferredAuthentications=password,keyboard-interactive",
    "-o", "PubkeyAuthentication=no",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "ConnectTimeout=15",
    "-o", "NumberOfPasswordPrompts=1",
    f"{user}@{host}",
    "--",
    remote_cmd,
]
master_fd, slave_fd = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, close_fds=True)
os.close(slave_fd)
buf = b""
sent_pw = False
deadline = time.time() + 45
while time.time() < deadline:
    r, _, _ = select.select([master_fd], [], [], 0.5)
    if master_fd in r:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf += chunk
        low = buf.lower()
        if (not sent_pw) and (b"password:" in low or b"passphrase" in low):
            os.write(master_fd, (password + "\n").encode("utf-8"))
            sent_pw = True
            buf = b""
    if proc.poll() is not None:
        break
try:
    rc = proc.wait(timeout=15)
except subprocess.TimeoutExpired:
    proc.kill()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.close(master_fd)
    except OSError:
        pass
    raise SystemExit("One-time password SSH authentication timed out waiting for ssh exit")
try:
    os.close(master_fd)
except OSError:
    pass
if rc != 0:
    raise SystemExit(f"One-time password SSH authentication failed (exit_code={rc})")
PY
  unset KDK_BOOTSTRAP_PASSWORD
else
  [[ -f "$IDENTITY_FILE" ]] || die "Identity file not found: ${IDENTITY_FILE}"
  log "Authenticating with SSH key ${IDENTITY_FILE} on ${SSH_USER}@${HOST}:${PORT}..."
  ssh -i "$IDENTITY_FILE" -p "$PORT" \
    -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=15 \
    "${SSH_USER}@${HOST}" -- "$INSTALL_KEY_CMD"
fi

# Helper: from this point on, NEVER use password; always use dedicated Hub ops_ssh key
run_remote_key() {
  local target_host="$1"
  local remote_cmd="$2"
  ssh -i "$HUB_OPS_KEY" -p "$PORT" \
    -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=15 \
    "${SSH_USER}@${target_host}" -- "$remote_cmd"
}

# Verify key login works immediately before proceeding
run_remote_key "$HOST" 'id -un >/dev/null'
log "Verified dedicated Hub ops_ssh key login to ${SSH_USER}@${HOST}:${PORT}."

# Step 3: Install & join Tailscale
log "Ensuring Tailscale is installed and connected on ${HOST}..."
TS_IP="$(run_remote_key "$HOST" 'command -v tailscale >/dev/null 2>&1 && tailscale ip -4 2>/dev/null | head -n 1 | tr -d "[:space:]" || true')"
if [[ -z "$TS_IP" ]]; then
  run_remote_key "$HOST" 'command -v tailscale >/dev/null 2>&1 || (curl -fsSL https://tailscale.com/install.sh | ( [ "$(id -u)" -eq 0 ] && sh || sudo -n sh ))'
  if [[ -n "$TS_AUTH_KEY" ]]; then
    # Pass Tailscale auth key via stdin to avoid argv exposure in remote ps
    printf '%s\n' "$TS_AUTH_KEY" | ssh -i "$HUB_OPS_KEY" -p "$PORT" \
      -o BatchMode=yes -o IdentitiesOnly=yes \
      -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null \
      -o ConnectTimeout=15 \
      "${SSH_USER}@${HOST}" -- "read -r TSKEY && ( [ \"\$(id -u)\" -eq 0 ] && tailscale up --auth-key=\"\$TSKEY\" --hostname='${NODE_ID}' || sudo -n tailscale up --auth-key=\"\$TSKEY\" --hostname='${NODE_ID}' )"
    TS_IP="$(run_remote_key "$HOST" 'tailscale ip -4 2>/dev/null | head -n 1 | tr -d "[:space:]" || true')"
  fi
fi

if [[ -z "$TS_IP" ]]; then
  python3 - "$NODE_ID" "$HOST" "$SSH_USER" <<'PY'
import json, sys
node_id, host, user = sys.argv[1:]
print(json.dumps({
    "ok": False,
    "status": "awaiting_tailscale_auth",
    "node_id": node_id,
    "host": host,
    "message": f"Hub ops_ssh pubkey is installed on {user}@{host} and Tailscale is installed, but no tailscale_auth_key was provided. Pass tailscale_auth_key (or save one in Hub ~/.kestreldock/secrets/tailscale-auth-key) and re-run bootstrap_vps_node.",
}, ensure_ascii=False))
PY
  exit 0
fi
log "Node '${NODE_ID}' Tailscale IPv4: ${TS_IP}"

# Step 4: Tighten Hub pubkey in authorized_keys to `restrict,from="<HUB_IP>"` (POSIX shell, no remote python needed)
RESTRICTED_ENTRY="restrict,from=\"${HUB_IP}\" ${HUB_PUBKEY}"
run_remote_key "$TS_IP" "AUTH=\"\$HOME/.ssh/authorized_keys\"; TMP=\"\${AUTH}.tmp.\$\$\"; ( [ -f \"\$AUTH\" ] && grep -Fv '${HUB_KEY_BODY}' \"\$AUTH\" || true ) > \"\$TMP\"; printf '%s\n' '${RESTRICTED_ENTRY}' >> \"\$TMP\"; chmod 600 \"\$TMP\"; mv \"\$TMP\" \"\$AUTH\""
log "Tightened Hub ops_ssh pubkey on ${NODE_ID} to restrict,from=\"${HUB_IP}\"."

# Step 5: Install KestrelDock managed service bound to TS_IP:8790
WS_ARG=""
if [[ -n "$ALLOW_WORKSPACE" ]]; then
  WS_ARG="--allow-workspace '${ALLOW_WORKSPACE}'"
fi
SYS_FLAG=""
if [[ "$SSH_USER" == "root" ]]; then
  SYS_FLAG="--system"
else
  run_remote_key "$TS_IP" 'loginctl enable-linger "$USER" 2>/dev/null || sudo -n loginctl enable-linger "$USER" 2>/dev/null || true'
fi
log "Installing KestrelDock managed service on ${NODE_ID} (${TS_IP}:8790)..."
GH_PROXY_PREFIX=""
REMOTE_PROXY_ENV=""
if [[ -n "${KDK_GH_PROXY:-}" ]]; then
  [[ "$KDK_GH_PROXY" =~ ^https?://[A-Za-z0-9._:/-]+$ ]] || die "Invalid KDK_GH_PROXY '${KDK_GH_PROXY}'"
  GH_PROXY_PREFIX="${KDK_GH_PROXY%/}/"
  REMOTE_PROXY_ENV="KDK_GH_PROXY='${KDK_GH_PROXY}' "
fi
INSTALL_SCRIPT_URL="${GH_PROXY_PREFIX}https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh"
run_remote_key "$TS_IP" "curl -fsSL '${INSTALL_SCRIPT_URL}' | ${REMOTE_PROXY_ENV}bash -s -- --install-service --host '${TS_IP}' --port 8790 --node-id '${NODE_ID}' ${SYS_FLAG} ${WS_ARG}"

# Wait for /health on TS_IP:8790
HEALTH_OK=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS --max-time 3 "http://${TS_IP}:8790/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 2
done
[[ "$HEALTH_OK" -eq 1 ]] || die "KestrelDock gateway on http://${TS_IP}:8790/health did not become ready in time"
log "Verified KestrelDock gateway health at http://${TS_IP}:8790/health."

# Step 6: Pin Tailscale ed25519 host key + read node gateway master_token + register in Hub nodes.yaml
mkdir -p "$(dirname "$KNOWN_HOSTS")"
chmod 700 "$(dirname "$KNOWN_HOSTS")"
touch "$KNOWN_HOSTS"
chmod 600 "$KNOWN_HOSTS"
SCANNED="$(ssh-keyscan -T 5 -p "$PORT" -t ed25519 "$TS_IP" 2>/dev/null | grep -v '^#' | head -n 1 || true)"
[[ -n "$SCANNED" ]] || die "ssh-keyscan failed for ${TS_IP}:${PORT}"
KH_TARGET="$TS_IP"
if [[ "$PORT" != "22" ]]; then
  KH_TARGET="[${TS_IP}]:${PORT}"
fi
ssh-keygen -R "$KH_TARGET" -f "$KNOWN_HOSTS" >/dev/null 2>&1 || true
printf '%s\n' "$SCANNED" >> "$KNOWN_HOSTS"
chmod 600 "$KNOWN_HOSTS"

NODE_TOKEN="$(ssh -i "$HUB_OPS_KEY" -p "$PORT" \
  -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${KNOWN_HOSTS}" \
  -o ConnectTimeout=10 \
  "${SSH_USER}@${TS_IP}" -- "awk '/^master_token:/ {v=\$2; gsub(/^[\x22\x27]|[\x22\x27]\$/, \"\", v); print v; exit}' \"\$HOME/.kestreldock/gateway.yaml\"")"
[[ -n "$NODE_TOKEN" ]] || die "Failed to read master_token from remote ~/.kestreldock/gateway.yaml"

KEY_REF="${HUB_OPS_KEY/#$HOME/\~}"
KH_REF="${KNOWN_HOSTS/#$HOME/\~}"

KDK_REMOTE_TOKEN="$NODE_TOKEN" python3 - "$NODES_FILE" "$NODE_ID" "$TS_IP" "$PORT" "$SSH_USER" "$KEY_REF" "$KH_REF" "$TAGS" <<'PY'
import os, sys, yaml
nodes_path, node_id, ts_ip, port, user, key_ref, kh_ref, tags_csv = sys.argv[1:]
token = os.environ["KDK_REMOTE_TOKEN"]
os.makedirs(os.path.dirname(nodes_path), exist_ok=True)
data = {}
if os.path.exists(nodes_path):
    with open(nodes_path, "r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
data.setdefault("version", 1)
nodes = data.setdefault("nodes", {})
tags = [t.strip() for t in tags_csv.split(",") if t.strip()]
existing = nodes.get(node_id)
entry = dict(existing) if isinstance(existing, dict) else {}
entry.setdefault("title", node_id)
entry.setdefault("readonly_only", False)
entry.setdefault("priority", 20)
entry.setdefault("timeout_seconds", 300)
entry.setdefault("description", "Bootstrapped via KDK Hub")
entry.update({
    "enabled": True,
    "url": f"http://{ts_ip}:8790",
    "allow_remote_shell": True,
    "trust_zone": "private_lan",
    "allow_private_http": True,
    "tags": tags,
    "deployment_transport": {
        "provider": "kdk_agent",
        "control_channel_id": f"federation:{node_id}",
    },
    "ops_ssh": {
        "enabled": True,
        "host": ts_ip,
        "port": int(port),
        "username": user,
        "identity_file": key_ref,
        "known_hosts_file": kh_ref,
    },
    "token": token,
})
nodes[node_id] = entry
tmp = nodes_path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True)
os.chmod(tmp, 0o600)
os.replace(tmp, nodes_path)
PY
unset NODE_TOKEN
log "Registered '${NODE_ID}' (http://${TS_IP}:8790 + ops_ssh) in ${NODES_FILE}."

# Step 7: Final pinned-key verification + optional sshd password-auth hardening
ssh -i "$HUB_OPS_KEY" -p "$PORT" \
  -o BatchMode=yes -o IdentitiesOnly=yes \
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${KNOWN_HOSTS}" \
  -o ConnectTimeout=10 \
  "${SSH_USER}@${TS_IP}" -- 'id -un >/dev/null'

PW_DISABLED=0
if [[ "$DISABLE_PASSWORD_AUTH" -eq 1 ]]; then
  log "Hardening sshd on ${NODE_ID} to disable PasswordAuthentication (key login already verified)..."
  ssh -i "$HUB_OPS_KEY" -p "$PORT" \
    -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${KNOWN_HOSTS}" \
    -o ConnectTimeout=15 \
    "${SSH_USER}@${TS_IP}" -- 'SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo -n"; $SUDO mkdir -p /etc/ssh/sshd_config.d && printf "PasswordAuthentication no\nKbdInteractiveAuthentication no\n" | $SUDO tee /etc/ssh/sshd_config.d/99-kdk-disable-password.conf >/dev/null && $SUDO sshd -t && ($SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl reload sshd 2>/dev/null || true)'
  PW_DISABLED=1
fi

python3 - "$NODE_ID" "$TS_IP" "$PORT" "$SSH_USER" "$AUTH_MODE" "$PW_DISABLED" <<'PY'
import json, sys
node_id, ts_ip, port, user, auth_mode, pw_disabled = sys.argv[1:]
print(json.dumps({
    "ok": True,
    "status": "succeeded",
    "node_id": node_id,
    "tailscale_ip": ts_ip,
    "url": f"http://{ts_ip}:8790",
    "ops_ssh_enabled": True,
    "ops_ssh_user": user,
    "ops_ssh_port": int(port),
    "initial_auth_mode": auth_mode,
    "password_auth_disabled": pw_disabled == "1",
    "security_note": (
        "SSH password login disabled after verifying Hub ops_ssh key."
        if pw_disabled == "1"
        else (
            "IMPORTANT: Initial password was used for one-time bootstrap. Rotate the password or re-run with disable_password_auth=true to invalidate it."
            if auth_mode == "password"
            else "Key-based zero-password bootstrap complete."
        )
    ),
}, ensure_ascii=False))
PY
