#!/usr/bin/env bash
set -euo pipefail

# KestrelDock (kdk) Universal Installer for Linux & macOS
# Default mode (P26.8): installs into a managed release root with
# releases/<TAG>, atomic active-release.json, run-kdk-serve.sh Watchdog,
# and CLI shims (no sudo / no in-place `npm install -g` required).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash -s -- --version v0.9.3 --install-service

KDK_REPO="${KDK_REPO:-ShawnZhang82/KestrelDock}"
KDK_GH_PROXY="${KDK_GH_PROXY:-}"
TARGET_VERSION="${KDK_VERSION:-}"
INSTALL_ROOT="${KDK_INSTALL_ROOT:-}"
BIN_DIR="${KDK_BIN_DIR:-}"
FROM_DIR=""
INSTALL_SERVICE=0
LEGACY_GLOBAL=0
FORCE=0
RESTART=0
AUTO_NODE=1
DRY_RUN=0

# Optional service flags forwarded when --install-service is passed
SERVICE_HOST=""
SERVICE_PORT=""
SERVICE_NODE_ID=""
SERVICE_PROFILE=""
SERVICE_SYSTEM=0
SERVICE_ALLOW_WORKSPACES=()

MIN_NODE_MAJOR=22
MIN_NODE_MINOR=5
MIN_NODE_PATCH=0
FALLBACK_NODE_VERSION="v22.14.0"

log()  { printf '[kdk-install] %s\n' "$*"; }
warn() { printf '[kdk-install] WARN: %s\n' "$*" >&2; }
die()  { printf '[kdk-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
KestrelDock (kdk) Installer for Linux & macOS

Options:
  --version <ver>           Install a specific release tag (e.g. v0.9.3 or 0.9.3)
  --install-root <dir>      Managed release root (default: $HOME/.local/share/kestreldock,
                            or /opt/kestreldock when running as root)
  --bin-dir <dir>           Directory for kdk/kestreldock CLI shims (default: $HOME/.local/bin,
                            or /usr/local/bin when running as root)
  --install-service         Configure and start managed background service after install
                            (gateway port 8790 is NOT opened unless this flag is set)
  --from-dir <dir>          Install offline from a local directory containing the release
                            tarball and SHA256SUMS.txt (and optional .manifest.json)
  --legacy-global           Use legacy global npm package installation (kestreldock-<ver>.tgz)
  --force                   Reinstall even if the target version is already active
  --restart                 Restart active KestrelDock systemd / LaunchAgent services after install
  --no-auto-node            Do not auto-install Node.js 22 if missing or outdated
  --dry-run                 Detect system, Node.js, and target version without modifying anything
  --host <ip>               (with --install-service) Gateway bind host
  --port <port>             (with --install-service) Gateway listen port (default: 8790)
  --node-id <id>            (with --install-service) Explicit node ID
  --profile <name>          (with --install-service) KestrelDock profile name
  --allow-workspace <dir>   (with --install-service) Repeatable allowed workspace path
  --system                  (with --install-service, Linux) Install system systemd unit (requires root)
  -h, --help                Show this help message

Environment Variables:
  KDK_REPO                  GitHub repository (default: ShawnZhang82/KestrelDock)
  KDK_VERSION               Same as --version
  KDK_INSTALL_ROOT          Same as --install-root
  KDK_BIN_DIR               Same as --bin-dir
  KDK_GH_PROXY              Optional GitHub download proxy prefix (e.g. https://ghfast.top/)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || die "--version requires a value"
      TARGET_VERSION="$2"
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
    --from-dir)
      [[ $# -ge 2 ]] || die "--from-dir requires a value"
      FROM_DIR="$2"
      shift 2
      ;;
    --install-service)
      INSTALL_SERVICE=1
      shift
      ;;
    --legacy-global)
      LEGACY_GLOBAL=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --restart)
      RESTART=1
      shift
      ;;
    --no-auto-node)
      AUTO_NODE=0
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --host)
      [[ $# -ge 2 ]] || die "--host requires a value"
      SERVICE_HOST="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a value"
      SERVICE_PORT="$2"
      shift 2
      ;;
    --node-id)
      [[ $# -ge 2 ]] || die "--node-id requires a value"
      SERVICE_NODE_ID="$2"
      shift 2
      ;;
    --profile)
      [[ $# -ge 2 ]] || die "--profile requires a value"
      SERVICE_PROFILE="$2"
      shift 2
      ;;
    --allow-workspace)
      [[ $# -ge 2 ]] || die "--allow-workspace requires a value"
      SERVICE_ALLOW_WORKSPACES+=("$2")
      shift 2
      ;;
    --system)
      SERVICE_SYSTEM=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

if [[ -z "$FROM_DIR" ]]; then
  command -v curl >/dev/null 2>&1 || die "curl is required to run this installer (or pass --from-dir)."
fi

# ---------------------------------------------------------------------------
# 1. Detect OS, Architecture & Managed Paths
# ---------------------------------------------------------------------------
detect_platform() {
  local raw_os raw_arch
  raw_os="$(uname -s)"
  raw_arch="$(uname -m)"

  case "$raw_os" in
    Linux)  OS="linux" ;;
    Darwin) OS="macos" ;;
    *)      die "Unsupported OS: $raw_os (use scripts/install.ps1 on Windows)" ;;
  esac

  case "$raw_arch" in
    x86_64|amd64)   ARCH="x64" ;;
    arm64|aarch64)  ARCH="arm64" ;;
    *)              die "Unsupported CPU architecture: $raw_arch" ;;
  esac

  if [[ -z "$INSTALL_ROOT" ]]; then
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      INSTALL_ROOT="/opt/kestreldock"
    else
      INSTALL_ROOT="${HOME}/.local/share/kestreldock"
    fi
  fi
  INSTALL_ROOT="${INSTALL_ROOT%/}"

  if [[ -z "$BIN_DIR" ]]; then
    if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      BIN_DIR="/usr/local/bin"
    else
      BIN_DIR="${HOME}/.local/bin"
    fi
  fi
  BIN_DIR="${BIN_DIR%/}"

  log "Detected platform: ${OS}-${ARCH} (${raw_os} ${raw_arch})"
  if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
    log "Managed install root: ${INSTALL_ROOT} (shims: ${BIN_DIR})"
  else
    log "Install mode: legacy global npm (--legacy-global)"
  fi
}

# ---------------------------------------------------------------------------
# 2. Check / Auto-install Node.js >= 22.5.0 with node:sqlite
# ---------------------------------------------------------------------------
node_meets_requirement() {
  command -v node >/dev/null 2>&1 || return 1
  if [[ "$LEGACY_GLOBAL" -eq 1 ]]; then
    command -v npm >/dev/null 2>&1 || return 1
  fi

  local ver major minor patch
  ver="$(node -v 2>/dev/null || true)"
  ver="${ver#v}"
  IFS='.' read -r major minor patch <<< "${ver%%-*}"
  [[ "${major:-0}" =~ ^[0-9]+$ ]] || return 1
  [[ "${minor:-0}" =~ ^[0-9]+$ ]] || return 1
  [[ "${patch:-0}" =~ ^[0-9]+$ ]] || return 1

  if (( major > MIN_NODE_MAJOR )); then
    :
  elif (( major == MIN_NODE_MAJOR && minor > MIN_NODE_MINOR )); then
    :
  elif (( major == MIN_NODE_MAJOR && minor == MIN_NODE_MINOR && patch >= MIN_NODE_PATCH )); then
    :
  else
    return 1
  fi

  node -e "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))" >/dev/null 2>&1
}

install_node_22() {
  log "Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH} (with node:sqlite) not found; installing Node.js 22..."

  if [[ "$OS" == "macos" ]]; then
    if command -v brew >/dev/null 2>&1; then
      log "Installing node@22 via Homebrew..."
      brew install node@22
      local brew_prefix
      brew_prefix="$(brew --prefix node@22 2>/dev/null || true)"
      if [[ -n "$brew_prefix" && -d "$brew_prefix/bin" ]]; then
        export PATH="$brew_prefix/bin:$PATH"
      fi
      return 0
    fi
    warn "Homebrew not found on macOS; falling back to official Node.js tarball installation into \$HOME/.local/lib/nodejs."
  fi

  local node_os="$OS"
  [[ "$node_os" == "macos" ]] && node_os="darwin"

  local node_ver=""
  node_ver="$(curl -fsSL --max-time 15 https://nodejs.org/dist/index.json 2>/dev/null \
    | grep -oE '"version":"v22\.[0-9]+\.[0-9]+"' \
    | head -n 1 \
    | sed -E 's/"version":"([^"]+)"/\1/' || true)"
  [[ -n "$node_ver" ]] || node_ver="$FALLBACK_NODE_VERSION"

  local ext="tar.xz"
  if [[ "$node_os" == "darwin" ]] || ! command -v xz >/dev/null 2>&1; then
    ext="tar.gz"
  fi

  local pkg="node-${node_ver}-${node_os}-${ARCH}"
  local url="https://nodejs.org/dist/${node_ver}/${pkg}.${ext}"
  local tmp_node
  tmp_node="$(mktemp -d)"

  log "Downloading ${url}..."
  curl -fsSL "$url" -o "${tmp_node}/${pkg}.${ext}"

  local install_base="$HOME/.local/lib/nodejs"
  mkdir -p "$install_base" "$HOME/.local/bin"
  rm -rf "${install_base:?}/${pkg}"

  if [[ "$ext" == "tar.xz" ]]; then
    tar -xJf "${tmp_node}/${pkg}.${ext}" -C "$install_base"
  else
    tar -xzf "${tmp_node}/${pkg}.${ext}" -C "$install_base"
  fi
  rm -rf "$tmp_node"

  ln -sf "${install_base}/${pkg}/bin/node" "$HOME/.local/bin/node"
  ln -sf "${install_base}/${pkg}/bin/npm"  "$HOME/.local/bin/npm"
  ln -sf "${install_base}/${pkg}/bin/npx"  "$HOME/.local/bin/npx"
  export PATH="$HOME/.local/bin:$PATH"

  log "Installed Node.js ${node_ver} into ${install_base}/${pkg}"
  warn "Ensure \$HOME/.local/bin is in your shell PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")."
}

ensure_node() {
  if node_meets_requirement; then
    NODE_BIN="$(command -v node)"
    log "Node.js dependency OK: $(node -v) (${NODE_BIN}, node:sqlite verified)"
    return 0
  fi

  local current_node="not installed"
  command -v node >/dev/null 2>&1 && current_node="$(node -v 2>/dev/null || echo unknown)"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    NODE_BIN="$(command -v node 2>/dev/null || echo node)"
    log "[dry-run] Node.js check: ${current_node} (requires >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}; would auto-install=$( [[ $AUTO_NODE -eq 1 ]] && echo yes || echo no ))"
    return 0
  fi

  if [[ "$AUTO_NODE" -ne 1 ]]; then
    die "Node.js >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH} with node:sqlite is required (found: ${current_node}). Re-run without --no-auto-node or install Node.js 22+ manually."
  fi

  install_node_22
  node_meets_requirement || die "Node.js installation completed, but node >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH} with node:sqlite is still unavailable in PATH."
  NODE_BIN="$(command -v node)"
  log "Node.js ready: $(node -v) (${NODE_BIN})"
}

# ---------------------------------------------------------------------------
# 3. Guard Pre-existing SSH Symlink Layouts & Resolve Target Version
# ---------------------------------------------------------------------------
check_ssh_symlink_layout() {
  [[ "$LEGACY_GLOBAL" -eq 0 ]] || return 0
  local candidate_current="${INSTALL_ROOT}/current"
  if [[ -L "$candidate_current" ]]; then
    die "Detected pre-existing SSH symlink layout at '${candidate_current}'. Refusing to overwrite it silently. Migrate with 'bash scripts/linux/install-service.sh migrate-managed --install-root ${INSTALL_ROOT}' or install into a separate root via '--install-root \$HOME/.local/share/kestreldock'."
  fi
  if [[ "$INSTALL_ROOT" != "/opt/kestreldock" && -L "/opt/kestreldock/current" ]]; then
    warn "Notice: a legacy SSH symlink layout exists at /opt/kestreldock/current; installing cleanly into separate managed root '${INSTALL_ROOT}'."
  fi
}

proxy_url() {
  local url="$1"
  if [[ -n "$KDK_GH_PROXY" ]]; then
    local p="${KDK_GH_PROXY%/}"
    printf '%s/%s' "$p" "$url"
  else
    printf '%s' "$url"
  fi
}

resolve_target_version() {
  if [[ -n "$TARGET_VERSION" ]]; then
    TAG="v${TARGET_VERSION#v}"
    VER="${TAG#v}"
    if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._-]{1,48})?$ ]]; then
      die "Invalid release version/tag: '${TARGET_VERSION}'"
    fi
    log "Using requested release: ${TAG}"
    return 0
  fi

  if [[ -n "$FROM_DIR" ]]; then
    [[ -d "$FROM_DIR" ]] || die "--from-dir directory does not exist: ${FROM_DIR}"
    local found=""
    if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
      found="$(find "$FROM_DIR" -maxdepth 1 -type f -name 'kestreldock-v*-universal.tar.gz' 2>/dev/null | sort -V | tail -n 1 || true)"
      if [[ -n "$found" && "$(basename "$found")" =~ ^kestreldock-(v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._-]{1,48})?)-universal\.tar\.gz$ ]]; then
        TAG="${BASH_REMATCH[1]}"
        VER="${TAG#v}"
        log "Resolved release from --from-dir: ${TAG}"
        return 0
      fi
    else
      found="$(find "$FROM_DIR" -maxdepth 1 -type f -name 'kestreldock-*.tgz' 2>/dev/null | sort -V | tail -n 1 || true)"
      if [[ -n "$found" && "$(basename "$found")" =~ ^kestreldock-([0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._-]{1,48})?)\.tgz$ ]]; then
        VER="${BASH_REMATCH[1]}"
        TAG="v${VER}"
        log "Resolved legacy release from --from-dir: ${TAG}"
        return 0
      fi
    fi
    die "Could not infer release version from --from-dir '${FROM_DIR}'. Pass --version vX.Y.Z."
  fi

  log "Checking latest release for ${KDK_REPO}..."
  local api_url="https://api.github.com/repos/${KDK_REPO}/releases/latest"
  TAG="$(curl -fsSL --max-time 15 -H 'Accept: application/vnd.github+json' "$api_url" 2>/dev/null \
    | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"v?[0-9]+\.[0-9]+\.[0-9]+[^"]*"' \
    | head -n 1 \
    | sed -E 's/.*"([^"]+)"$/\1/' || true)"

  if [[ -z "$TAG" ]]; then
    local latest_url
    latest_url="$(curl -fsSLI --max-time 15 -o /dev/null -w '%{url_effective}' "https://github.com/${KDK_REPO}/releases/latest" 2>/dev/null || true)"
    if [[ "$latest_url" =~ /releases/tag/(v?[0-9]+\.[0-9]+\.[0-9]+[^/?#]*) ]]; then
      TAG="${BASH_REMATCH[1]}"
    fi
  fi

  [[ -n "$TAG" ]] || die "Unable to determine latest release tag from GitHub. Pass --version vX.Y.Z or check network connectivity."
  TAG="v${TAG#v}"
  VER="${TAG#v}"
  log "Latest release: ${TAG}"
}

detect_installed_version() {
  INSTALLED_VERSION=""
  INSTALLED_ACTIVE_RELEASE=""
  INSTALLED_PKG_PATH=""

  if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
    local ptr_file="${INSTALL_ROOT}/active-release.json"
    if [[ -f "$ptr_file" ]]; then
      if command -v node >/dev/null 2>&1; then
        INSTALLED_ACTIVE_RELEASE="$(node -e "const fs=require('fs');try{const p=JSON.parse(fs.readFileSync(process.argv[1],'utf8').replace(/^\\uFEFF/,''));if(typeof p.active==='string')console.log(p.active);}catch{}" "$ptr_file" 2>/dev/null || true)"
      else
        INSTALLED_ACTIVE_RELEASE="$(grep -oE '"active"[[:space:]]*:[[:space:]]*"[^"]+"' "$ptr_file" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
      fi
      if [[ -n "$INSTALLED_ACTIVE_RELEASE" ]]; then
        INSTALLED_PKG_PATH="${INSTALL_ROOT}/releases/${INSTALLED_ACTIVE_RELEASE}/package.json"
        if [[ -f "$INSTALLED_PKG_PATH" ]]; then
          INSTALLED_VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$INSTALLED_PKG_PATH" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
        else
          INSTALLED_VERSION="${INSTALLED_ACTIVE_RELEASE#v}"
        fi
        return 0
      fi
    fi
    return 0
  fi

  local candidates=()
  if command -v npm >/dev/null 2>&1; then
    local global_root
    global_root="$(npm root -g 2>/dev/null || true)"
    [[ -n "$global_root" ]] && candidates+=("${global_root}/kestreldock/package.json")
  fi
  candidates+=("$HOME/.local/lib/node_modules/kestreldock/package.json")
  candidates+=("/opt/homebrew/lib/node_modules/kestreldock/package.json")
  candidates+=("/usr/local/lib/node_modules/kestreldock/package.json")

  local pkg_json
  for pkg_json in "${candidates[@]}"; do
    if [[ -f "$pkg_json" ]]; then
      INSTALLED_VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$pkg_json" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
      if [[ -n "$INSTALLED_VERSION" ]]; then
        INSTALLED_PKG_PATH="$pkg_json"
        return 0
      fi
    fi
  done
}

# ---------------------------------------------------------------------------
# 4. Acquire Artifact & Verify SHA-256 (+ optional .manifest.json)
# ---------------------------------------------------------------------------
compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    "$NODE_BIN" -e "import('node:crypto').then(async c => { const fs = await import('node:fs'); const h = c.createHash('sha256'); h.update(fs.readFileSync(process.argv[1])); console.log(h.digest('hex')); })" "$file"
  fi
}

download_and_verify() {
  local artifact_name
  if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
    artifact_name="kestreldock-${TAG}-universal.tar.gz"
  else
    artifact_name="kestreldock-${VER}.tgz"
  fi

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR:-}"' EXIT

  TARBALL_PATH="${TMP_DIR}/${artifact_name}"
  local sums_path="${TMP_DIR}/SHA256SUMS.txt"
  local manifest_path="${TMP_DIR}/${artifact_name}.manifest.json"
  local have_manifest=0

  if [[ -n "$FROM_DIR" ]]; then
    local src_tar="${FROM_DIR}/${artifact_name}"
    local src_sums="${FROM_DIR}/SHA256SUMS.txt"
    local src_manifest="${FROM_DIR}/${artifact_name}.manifest.json"
    [[ -f "$src_tar" ]] || die "Artifact not found in --from-dir: ${src_tar}"
    [[ -f "$src_sums" ]] || die "SHA256SUMS.txt not found in --from-dir: ${src_sums}"
    cp "$src_tar" "$TARBALL_PATH"
    cp "$src_sums" "$sums_path"
    if [[ -f "$src_manifest" ]]; then
      cp "$src_manifest" "$manifest_path"
      have_manifest=1
    fi
    log "Loaded ${artifact_name} and SHA256SUMS.txt from ${FROM_DIR}"
  else
    local base_url="https://github.com/${KDK_REPO}/releases/download/${TAG}"
    local tarball_url sums_url manifest_url
    tarball_url="$(proxy_url "${base_url}/${artifact_name}")"
    sums_url="$(proxy_url "${base_url}/SHA256SUMS.txt")"
    manifest_url="$(proxy_url "${base_url}/${artifact_name}.manifest.json")"

    log "Downloading ${artifact_name}..."
    curl -fL --progress-bar "$tarball_url" -o "$TARBALL_PATH"

    log "Downloading SHA256SUMS.txt..."
    curl -fsSL "$sums_url" -o "$sums_path"

    if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
      if curl -fsSL --max-time 15 "$manifest_url" -o "$manifest_path" 2>/dev/null; then
        have_manifest=1
      fi
    fi
  fi

  local expected actual
  expected="$(awk -v f="$artifact_name" '{gsub(/^\*/, "", $2); if ($2 == f) { print tolower($1); exit }}' "$sums_path")"
  [[ -n "$expected" ]] || die "Entry '${artifact_name}' not found in SHA256SUMS.txt; aborting."

  actual="$(compute_sha256 "$TARBALL_PATH" | tr '[:upper:]' '[:lower:]')"
  if [[ "$actual" != "$expected" ]]; then
    die "SHA-256 checksum mismatch for ${artifact_name}! expected=${expected} actual=${actual}"
  fi
  log "SHA-256 verified: ${actual}"

  if [[ "$have_manifest" -eq 1 ]]; then
    "$NODE_BIN" -e "
      const fs = require('node:fs');
      const m = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
      const expectedSha = process.argv[2].toLowerCase();
      const expectedArtifact = process.argv[3];
      if (m.package !== 'kestreldock') throw new Error('Unexpected manifest package: ' + m.package);
      if (m.artifact && m.artifact !== expectedArtifact) throw new Error('Manifest artifact mismatch: ' + m.artifact);
      if (typeof m.sha256 !== 'string' || m.sha256.toLowerCase() !== expectedSha) {
        throw new Error('Manifest sha256 mismatch: ' + m.sha256 + ' != ' + expectedSha);
      }
    " "$manifest_path" "$actual" "$artifact_name" || die "Release manifest verification failed for ${artifact_name}."
    log "Release manifest verified: ${artifact_name}.manifest.json"
  fi
}

# ---------------------------------------------------------------------------
# 5a. Managed Release Layout Extraction, Pointer, Watchdog & CLI Shims
# ---------------------------------------------------------------------------
assert_archive_safe() {
  local archive="$1"
  local listing
  listing="$(tar -tvzf "$archive" 2>/dev/null)" || die "Failed to inspect archive entries for ${archive}"

  # Reject symlinks (l) and hardlinks (h) directly from tar headers before extraction
  if printf '%s\n' "$listing" | grep -qE '^[lh]'; then
    die "Archive rejected: contains symlink or hardlink entry."
  fi

  local paths
  paths="$(tar -tzf "$archive" 2>/dev/null)" || die "Failed to list archive paths for ${archive}"
  if printf '%s\n' "$paths" | grep -qE '(^/|^\.\./|/\.\./|/\.\.$|^\.\.$)'; then
    die "Archive rejected: contains unsafe absolute or parent-traversal path."
  fi
}

assert_no_symlinks_in_tree() {
  local root="$1"
  "$NODE_BIN" -e "
    const fs = require('node:fs');
    const path = require('node:path');
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) {
          throw new Error('Symlink rejected in extracted release tree: ' + full);
        }
        if (st.isDirectory()) walk(full);
        else if (!st.isFile()) throw new Error('Unsupported file entry in release tree: ' + full);
      }
    }
    walk(process.argv[1]);
  " "$root"
}

write_watchdog_script() {
  local target_path="$1"
  local escaped_root="$INSTALL_ROOT"
  local escaped_node="$NODE_BIN"

  cat > "$target_path" <<EOF
#!/usr/bin/env bash
set -uo pipefail

# KestrelDock Managed Release Watchdog Launcher (Linux & macOS)
# Reads active-release.json atomically, promotes pending releases via kdk serve,
# restarts immediately on exit code 42, forwards SIGTERM/SIGINT, and
# autonomously rolls back to active if pending fails or entrypoint is missing.

INSTALL_ROOT="\${KDK_INSTALL_ROOT:-${escaped_root}}"
NODE_BIN="\${KDK_NODE_BIN:-${escaped_node}}"
if [[ ! -x "\$NODE_BIN" ]]; then
  NODE_BIN="\$(command -v node 2>/dev/null || true)"
fi
if [[ -z "\$NODE_BIN" || ! -x "\$NODE_BIN" ]]; then
  for c in "\$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "\$c" ]]; then NODE_BIN="\$c"; break; fi
  done
fi
[[ -n "\$NODE_BIN" && -x "\$NODE_BIN" ]] || { echo "[kdk-watchdog] ERROR: node executable not found" >&2; exit 1; }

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
  local sig="\$1"
  STOP_REQUESTED=1
  if [[ -n "\$CHILD_PID" ]] && kill -0 "\$CHILD_PID" 2>/dev/null; then
    kill -"\$sig" "\$CHILD_PID" 2>/dev/null || true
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
    const raw = fs.readFileSync(ptrPath, "utf8").replace(/^\uFEFF/, "");
    const ptr = JSON.parse(raw);
    if (!isSafe(ptr.active)) throw new Error("Invalid active release in active-release.json");
    const now = new Date().toISOString();
    const maxAttempts = (typeof ptr.max_pending_attempts === "number" && ptr.max_pending_attempts >= 1) ? ptr.max_pending_attempts : 2;
    const attempts = (typeof ptr.pending_attempts === "number" && ptr.pending_attempts >= 0) ? ptr.pending_attempts : 0;

    if (ptr.pending) {
      const pendingValid = isSafe(ptr.pending);
      const pendingEntry = pendingValid ? path.join(root, "releases", ptr.pending, "dist", "dispatcher", "cli", "index.js") : "";
      const missingEntry = !pendingValid || !fs.existsSync(pendingEntry);
      if (attempts >= maxAttempts || missingEntry) {
        const failedPending = String(ptr.pending);
        const reason = missingEntry
          ? ("pending_entrypoint_missing:" + failedPending)
          : ("watchdog_auto_rollback:" + failedPending);
        ptr.pending = null;
        ptr.pending_attempts = 0;
        ptr.last_switch_status = "rolled_back";
        ptr.last_switch_reason = reason.slice(0, 256);
        ptr.last_switch_at = now;
        ptr.updated_at = now;
        saveAtomic(ptr);
        console.error("[kdk-watchdog] " + now + " autonomous rollback from failed pending " + failedPending + " -> active " + ptr.active);
      } else {
        ptr.pending_attempts = attempts + 1;
        ptr.updated_at = now;
        saveAtomic(ptr);
        process.stdout.write(ptr.pending + "\n");
        process.exit(0);
      }
    }

    const activeEntry = path.join(root, "releases", ptr.active, "dist", "dispatcher", "cli", "index.js");
    if (!fs.existsSync(activeEntry)) {
      throw new Error("Active release entrypoint missing: " + activeEntry);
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
  TARGET_RELEASE="\$(select_launch_release)" || {
    echo "[kdk-watchdog] ERROR: failed to resolve launch release from \${INSTALL_ROOT}/active-release.json" >&2
    exit 1
  }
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

  if [[ "\$STOP_REQUESTED" -eq 1 || -f "\$STOP_FLAG" ]]; then
    echo "[kdk-watchdog] stop requested; exiting launcher."
    break
  fi
  if [[ "\$EXIT_CODE" -eq 0 ]]; then
    echo "[kdk-watchdog] kdk serve exited cleanly (0); exiting launcher."
    break
  fi
  if [[ "\$EXIT_CODE" -eq 42 ]]; then
    RAPID_FAILURES=0
    echo "[kdk-watchdog] kdk serve requested release switch/restart (exit 42); relaunching in \${SWITCH_DELAY}s..."
    sleep "\$SWITCH_DELAY"
    continue
  fi

  if (( ELAPSED < 5 )); then
    RAPID_FAILURES=\$(( RAPID_FAILURES + 1 ))
  else
    RAPID_FAILURES=0
  fi
  DELAY="\$CRASH_DELAY"
  if (( RAPID_FAILURES >= 5 )); then
    DELAY="\$RAPID_BACKOFF_DELAY"
  fi
  echo "[kdk-watchdog] kdk serve (\${TARGET_RELEASE}) exited with code \${EXIT_CODE}; restarting in \${DELAY}s..." >&2
  sleep "\$DELAY"
done
EOF
  chmod 0755 "$target_path"
}

write_cli_shim() {
  local shim_path="$1"
  local tmp_shim="${shim_path}.tmp.$$"
  local escaped_root="$INSTALL_ROOT"
  local escaped_node="$NODE_BIN"

  rm -f "$tmp_shim"
  cat > "$tmp_shim" <<EOF
#!/usr/bin/env bash
set -euo pipefail

INSTALL_ROOT="\${KDK_INSTALL_ROOT:-${escaped_root}}"
NODE_BIN="\${KDK_NODE_BIN:-${escaped_node}}"
if [[ ! -x "\$NODE_BIN" ]]; then
  NODE_BIN="\$(command -v node 2>/dev/null || true)"
fi
if [[ -z "\$NODE_BIN" || ! -x "\$NODE_BIN" ]]; then
  for c in "\$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "\$c" ]]; then NODE_BIN="\$c"; break; fi
  done
fi
[[ -n "\$NODE_BIN" && -x "\$NODE_BIN" ]] || { echo "[kdk] ERROR: node executable not found" >&2; exit 1; }

ACTIVE_RELEASE="\$("\$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const root = process.argv[1];
  const ptrPath = path.join(root, "active-release.json");
  const safeRe = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/;
  const ptr = JSON.parse(fs.readFileSync(ptrPath, "utf8").replace(/^\uFEFF/, ""));
  if (typeof ptr.active !== "string" || !safeRe.test(ptr.active) || ptr.active.includes("..")) {
    throw new Error("Invalid active release in " + ptrPath);
  }
  process.stdout.write(ptr.active);
' "\$INSTALL_ROOT")"

ENTRYPOINT="\${INSTALL_ROOT}/releases/\${ACTIVE_RELEASE}/dist/dispatcher/cli/index.js"
[[ -f "\$ENTRYPOINT" ]] || { echo "[kdk] ERROR: release entrypoint missing: \${ENTRYPOINT}" >&2; exit 1; }

export KDK_INSTALL_ROOT="\$INSTALL_ROOT"
export KDK_RELEASE_DIR="\$ACTIVE_RELEASE"
exec "\$NODE_BIN" "\$ENTRYPOINT" "\$@"
EOF
  chmod 0755 "$tmp_shim"
  mv -f "$tmp_shim" "$shim_path"
}

install_managed_release() {
  assert_archive_safe "$TARBALL_PATH"

  local stage_dir="${TMP_DIR}/stage-${TAG}"
  mkdir -p "$stage_dir"
  tar -xzf "$TARBALL_PATH" -C "$stage_dir"

  # Flatten npm/universal single top-level `package/` directory
  local extracted_root="$stage_dir"
  if [[ -d "${stage_dir}/package" && ! -L "${stage_dir}/package" ]]; then
    local top_count
    top_count="$(find "$stage_dir" -mindepth 1 -maxdepth 1 ! -name '._*' | wc -l | tr -d ' ')"
    if [[ "$top_count" == "1" ]]; then
      extracted_root="${stage_dir}/package"
    fi
  fi

  assert_no_symlinks_in_tree "$extracted_root"

  local staged_cli="${extracted_root}/dist/dispatcher/cli/index.js"
  [[ -f "$staged_cli" ]] || die "Release archive missing required entrypoint dist/dispatcher/cli/index.js"
  chmod 0755 "$staged_cli"

  mkdir -p "${INSTALL_ROOT}/releases" "${INSTALL_ROOT}/logs" "$BIN_DIR"

  local target_release_dir="${INSTALL_ROOT}/releases/${TAG}"
  local tmp_dest="${INSTALL_ROOT}/releases/.staging-${TAG}-$$"
  rm -rf "$tmp_dest"
  cp -R "$extracted_root" "$tmp_dest"

  if [[ -d "$target_release_dir" ]]; then
    rm -rf "$target_release_dir"
  fi
  mv "$tmp_dest" "$target_release_dir"

  # Atomically write or update active-release.json (retaining previous on upgrade)
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    const root = process.argv[1];
    const tag = process.argv[2];
    const ptrPath = path.join(root, "active-release.json");
    const safeRe = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]{1,48})?$/;
    if (!safeRe.test(tag) || tag.includes("..")) throw new Error("Unsafe tag: " + tag);
    let prev = null;
    let switchStatus = "none";
    let switchReason = null;
    let switchAt = null;
    const now = new Date().toISOString();
    if (fs.existsSync(ptrPath)) {
      try {
        const old = JSON.parse(fs.readFileSync(ptrPath, "utf8").replace(/^\uFEFF/, ""));
        if (typeof old.active === "string" && safeRe.test(old.active) && !old.active.includes("..")) {
          if (old.active !== tag) {
            prev = old.active;
            switchStatus = "promoted";
            switchReason = "installer_upgrade:" + tag;
            switchAt = now;
          } else {
            prev = (typeof old.previous === "string" && safeRe.test(old.previous)) ? old.previous : null;
            switchStatus = old.last_switch_status || "none";
            switchReason = old.last_switch_reason ?? null;
            switchAt = old.last_switch_at ?? null;
          }
        }
      } catch {}
    }
    const nextPtr = {
      schema_version: 1,
      active: tag,
      pending: null,
      pending_attempts: 0,
      max_pending_attempts: 2,
      previous: prev,
      updated_at: now,
      last_switch_status: switchStatus,
      last_switch_reason: switchReason,
      last_switch_at: switchAt,
    };
    const tmp = path.join(root, "active-release.json." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify(nextPtr, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, ptrPath);
  ' "$INSTALL_ROOT" "$TAG"

  write_watchdog_script "${INSTALL_ROOT}/run-kdk-serve.sh"
  write_cli_shim "${BIN_DIR}/kdk"
  write_cli_shim "${BIN_DIR}/kestreldock"

  export PATH="${BIN_DIR}:$PATH"
  KDK_BIN="${BIN_DIR}/kdk"

  local cli_ver
  cli_ver="$("$KDK_BIN" --version 2>/dev/null || true)"
  log "Installed KestrelDock ${TAG}${cli_ver:+ (${cli_ver})} into ${target_release_dir}"
  log "Pointer updated: ${INSTALL_ROOT}/active-release.json (active=${TAG})"
  log "CLI shims installed: ${BIN_DIR}/kdk, ${BIN_DIR}/kestreldock"

  if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
    warn "Ensure ${BIN_DIR} is in your shell PATH (e.g. export PATH=\"${BIN_DIR}:\$PATH\")."
  fi
}

# ---------------------------------------------------------------------------
# 5b. Legacy Global npm Install Path (--legacy-global opt-out)
# ---------------------------------------------------------------------------
install_kdk_legacy_package() {
  local npm_prefix
  npm_prefix="$(npm prefix -g 2>/dev/null || true)"
  local use_user_prefix=0

  if [[ -n "$npm_prefix" && ! -w "$npm_prefix" && "${EUID:-$(id -u)}" -ne 0 ]]; then
    use_user_prefix=1
  fi

  if [[ "$use_user_prefix" -eq 1 ]]; then
    log "Global npm prefix (${npm_prefix}) is not writable; installing into \$HOME/.local..."
    mkdir -p "$HOME/.local/bin" "$HOME/.local/lib"
    npm install -g --prefix "$HOME/.local" "$TARBALL_PATH"
    export PATH="$HOME/.local/bin:$PATH"
    KDK_BIN="$HOME/.local/bin/kdk"
    warn "Ensure \$HOME/.local/bin is in your PATH."
  else
    log "Installing ${TARBALL_PATH} globally via npm..."
    npm install -g "$TARBALL_PATH"
    KDK_BIN="$(command -v kdk || true)"
  fi

  [[ -n "${KDK_BIN:-}" && -x "$KDK_BIN" ]] || KDK_BIN="$(command -v kdk || true)"
  [[ -n "${KDK_BIN:-}" ]] || die "kdk binary not found in PATH after installation."

  local cli_ver
  cli_ver="$("$KDK_BIN" --version 2>/dev/null || true)"
  log "Installed KestrelDock ${TAG}${cli_ver:+ (${cli_ver})} at ${KDK_BIN}"
  log "Running post-install self-check (kdk status)..."
  "$KDK_BIN" status >/dev/null 2>&1 && log "Self-check passed: kdk status OK" || warn "kdk status returned non-zero (may be first-time config init)."
}

# ---------------------------------------------------------------------------
# 6. Optional Service Install (--install-service) & Restart (--restart)
# ---------------------------------------------------------------------------
install_managed_service_if_requested() {
  [[ "$INSTALL_SERVICE" -eq 1 ]] || return 0
  if [[ "$LEGACY_GLOBAL" -eq 1 ]]; then
    warn "--install-service is for managed installs; skipping in --legacy-global mode."
    return 0
  fi

  local helper="${INSTALL_ROOT}/releases/${TAG}/scripts/linux/install-service.sh"
  [[ -f "$helper" ]] || die "Managed service helper not found at ${helper}"

  local svc_args=("install" "--install-root" "$INSTALL_ROOT")
  [[ -n "$SERVICE_HOST" ]] && svc_args+=("--host" "$SERVICE_HOST")
  [[ -n "$SERVICE_PORT" ]] && svc_args+=("--port" "$SERVICE_PORT")
  [[ -n "$SERVICE_NODE_ID" ]] && svc_args+=("--node-id" "$SERVICE_NODE_ID")
  [[ -n "$SERVICE_PROFILE" ]] && svc_args+=("--profile" "$SERVICE_PROFILE")
  [[ "$SERVICE_SYSTEM" -eq 1 ]] && svc_args+=("--system")
  local ws
  for ws in ${SERVICE_ALLOW_WORKSPACES[@]+"${SERVICE_ALLOW_WORKSPACES[@]}"}; do
    svc_args+=("--allow-workspace" "$ws")
  done

  log "Configuring managed background service via ${helper}..."
  bash "$helper" "${svc_args[@]}"
}

restart_services_if_requested() {
  [[ "$RESTART" -eq 1 ]] || return 0
  [[ "$INSTALL_SERVICE" -eq 0 ]] || return 0

  if [[ "$OS" == "macos" ]]; then
    if launchctl list 2>/dev/null | grep -q "com.kestreldock.serve"; then
      log "Restarting macOS LaunchAgent com.kestreldock.serve..."
      launchctl kickstart -k "gui/$(id -u)/com.kestreldock.serve" || warn "Failed to restart com.kestreldock.serve"
    else
      log "No active com.kestreldock.serve LaunchAgent found; skipping restart."
    fi
    return 0
  fi

  if command -v systemctl >/dev/null 2>&1; then
    local unit
    for unit in kdk-serve.service kdk-web.service; do
      if systemctl --user is-active --quiet "$unit" 2>/dev/null; then
        log "Restarting user service ${unit}..."
        systemctl --user restart "$unit" || warn "Failed to restart ${unit}"
      fi
    done
    if systemctl is-active --quiet kdk.service 2>/dev/null; then
      if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
        log "Restarting system service kdk.service..."
        systemctl restart kdk.service
      elif command -v sudo >/dev/null 2>&1; then
        log "Restarting system service kdk.service via sudo..."
        sudo -n systemctl restart kdk.service || warn "sudo non-interactive restart failed; run 'sudo systemctl restart kdk.service' manually."
      fi
    fi
  fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
detect_platform
check_ssh_symlink_layout
ensure_node
resolve_target_version
detect_installed_version

if [[ -n "$INSTALLED_VERSION" ]]; then
  log "Installed version: v${INSTALLED_VERSION}${INSTALLED_ACTIVE_RELEASE:+ (active=${INSTALLED_ACTIVE_RELEASE})}${INSTALLED_PKG_PATH:+ (${INSTALLED_PKG_PATH})}"
else
  log "Installed version: none"
fi

if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
  if [[ ( "$INSTALLED_ACTIVE_RELEASE" == "$TAG" || "$INSTALLED_VERSION" == "$VER" ) && "$FORCE" -ne 1 ]]; then
    log "KestrelDock is already at the target version (${TAG}). Use --force to reinstall."
    exit 0
  fi
else
  if [[ "$INSTALLED_VERSION" == "$VER" && "$FORCE" -ne 1 ]]; then
    log "KestrelDock is already at the target version (${TAG}). Use --force to reinstall."
    exit 0
  fi
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
    log "[dry-run] Would install kestreldock-${TAG}-universal.tar.gz (${KDK_REPO}) into managed root ${INSTALL_ROOT}/releases/${TAG}, verify SHA-256, update active-release.json, write run-kdk-serve.sh, and install shims in ${BIN_DIR} (install-service=${INSTALL_SERVICE})."
  else
    log "[dry-run] Would download kestreldock-${VER}.tgz from ${KDK_REPO} (${TAG}), verify SHA-256, and install globally via npm."
  fi
  exit 0
fi

download_and_verify
if [[ "$LEGACY_GLOBAL" -eq 0 ]]; then
  install_managed_release
  install_managed_service_if_requested
else
  install_kdk_legacy_package
fi
restart_services_if_requested

if [[ "$LEGACY_GLOBAL" -eq 0 && "$INSTALL_SERVICE" -eq 0 ]]; then
  log "Done! Gateway service was NOT started (port 8790 closed). Next steps:"
  log "  1) kdk web --open    # Launch Web Dashboard (includes 1-min model setup wizard)"
  log "  2) kdk setup         # Or run the 60-second terminal setup wizard"
  log "  3) kdk install mcp   # Connect Claude / Cursor / Antigravity / Gemini CLI"
  log "  4) kdk doctor        # Verify environment & model health"
  log "  (Optional: run 'bash ${INSTALL_ROOT}/releases/${TAG}/scripts/linux/install-service.sh install' to enable the background gateway.)"
else
  log "Done! Next steps: run 'kdk web --open' (Web Dashboard), 'kdk setup' (terminal wizard), or 'kdk doctor' (health check)."
fi
