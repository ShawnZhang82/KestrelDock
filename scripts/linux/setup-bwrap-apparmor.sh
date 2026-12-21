#!/usr/bin/env bash
# Least-privilege AppArmor profile helper for unprivileged Linux Bubblewrap (P13.1).
#
# On Ubuntu 24.04+ (kernel.apparmor_restrict_unprivileged_userns=1), unprivileged
# user accounts (such as KestrelDock's `ubuntu` service account) cannot invoke
# `/usr/bin/bwrap` unless a dedicated AppArmor profile grants `userns,` to
# `/usr/bin/bwrap` specifically—matching Ubuntu's shipped profiles for flatpak,
# buildah, crun, firefox, and chrome.
#
# Security properties:
# - Does NOT run KestrelDock as root.
# - Does NOT disable kernel.apparmor_restrict_unprivileged_userns globally.
# - Does NOT add the service user to the docker group.
#
# Usage:
#   scripts/linux/setup-bwrap-apparmor.sh --check
#   scripts/linux/setup-bwrap-apparmor.sh --dry-run
#   sudo scripts/linux/setup-bwrap-apparmor.sh --apply
#   sudo scripts/linux/setup-bwrap-apparmor.sh --uninstall

set -euo pipefail

PROFILE_PATH="/etc/apparmor.d/bwrap"
BWRAP_BIN="$(command -v bwrap || echo /usr/bin/bwrap)"
ACTION="${1:---check}"

render_profile() {
  cat <<EOF
# KestrelDock least-privilege Bubblewrap AppArmor profile (P13.1).
# Grants user-namespace creation strictly to ${BWRAP_BIN} so unprivileged
# service accounts can run KestrelDock bwrap sandboxes while keeping
# kernel.apparmor_restrict_unprivileged_userns=1 enforced host-wide.

abi <abi/4.0>,
include <tunables/global>

profile bwrap ${BWRAP_BIN} flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/bwrap>
}
EOF
}

probe_bwrap() {
  "${BWRAP_BIN}" \
    --unshare-net --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
    --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --chmod 1777 /tmp \
    -- /usr/bin/true
}

case "${ACTION}" in
  --check)
    if [[ ! -x "${BWRAP_BIN}" ]]; then
      echo "[error] bwrap binary not found at ${BWRAP_BIN}" >&2
      exit 1
    fi
    if probe_bwrap; then
      echo "[ok] Unprivileged Bubblewrap namespaces work under $(id -un) (uid=$(id -u))."
      exit 0
    else
      echo "[blocked] Bubblewrap failed under $(id -un) (uid=$(id -u)). Run: sudo $0 --apply" >&2
      exit 1
    fi
    ;;

  --dry-run)
    echo "[dry-run] Would write ${PROFILE_PATH}:"
    render_profile
    echo "[dry-run] Would load profile via: apparmor_parser -r ${PROFILE_PATH}"
    ;;

  --apply)
    if [[ "$(id -u)" -ne 0 ]]; then
      echo "[error] --apply requires root privileges (use sudo $0 --apply)" >&2
      exit 1
    fi
    if [[ ! -x "${BWRAP_BIN}" ]]; then
      echo "[error] bwrap binary not found at ${BWRAP_BIN}; install bubblewrap first" >&2
      exit 1
    fi
    render_profile > "${PROFILE_PATH}"
    chmod 0644 "${PROFILE_PATH}"
    apparmor_parser -r "${PROFILE_PATH}"
    echo "[ok] Installed and loaded ${PROFILE_PATH} for ${BWRAP_BIN}."
    if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
      if sudo -u "${SUDO_USER}" "${BWRAP_BIN}" \
        --unshare-net --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
        --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --chmod 1777 /tmp \
        -- /usr/bin/true; then
        echo "[ok] Verified unprivileged Bubblewrap under service account '${SUDO_USER}'."
      else
        echo "[error] Bubblewrap probe still failed under '${SUDO_USER}'." >&2
        exit 1
      fi
    fi
    ;;

  --uninstall)
    if [[ "$(id -u)" -ne 0 ]]; then
      echo "[error] --uninstall requires root privileges (use sudo $0 --uninstall)" >&2
      exit 1
    fi
    if [[ -f "${PROFILE_PATH}" ]]; then
      apparmor_parser -R "${PROFILE_PATH}" || true
      rm -f "${PROFILE_PATH}"
      echo "[ok] Removed ${PROFILE_PATH}."
    else
      echo "[info] ${PROFILE_PATH} not present."
    fi
    ;;

  *)
    echo "Usage: $0 [--check | --dry-run | --apply | --uninstall]" >&2
    exit 2
    ;;
esac
