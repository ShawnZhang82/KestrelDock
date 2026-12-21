#!/usr/bin/env bash
set -euo pipefail

# KestrelDock (kdk) Universal Installer for Linux & macOS
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/ShawnZhang82/KestrelDock/main/scripts/install.sh | bash -s -- --version v0.7.1 --restart

KDK_REPO="${KDK_REPO:-ShawnZhang82/KestrelDock}"
KDK_GH_PROXY="${KDK_GH_PROXY:-}"
TARGET_VERSION="${KDK_VERSION:-}"
FORCE=0
RESTART=0
AUTO_NODE=1
DRY_RUN=0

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
  --version <ver>   Install a specific release tag (e.g. v0.7.1 or 0.7.1)
  --force           Reinstall even if the target version is already installed
  --restart         Restart active KestrelDock systemd / LaunchAgent services after install
  --no-auto-node    Do not auto-install Node.js 22 if missing or outdated
  --dry-run         Detect system, Node.js, and target version without modifying anything
  -h, --help        Show this help message

Environment Variables:
  KDK_REPO          GitHub repository (default: ShawnZhang82/KestrelDock)
  KDK_VERSION       Same as --version
  KDK_GH_PROXY      Optional GitHub download proxy prefix (e.g. https://ghfast.top/)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || die "--version requires a value"
      TARGET_VERSION="$2"
      shift 2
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
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || die "curl is required to run this installer."

# ---------------------------------------------------------------------------
# 1. Detect OS and Architecture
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

  log "Detected platform: ${OS}-${ARCH} (${raw_os} ${raw_arch})"
}

# ---------------------------------------------------------------------------
# 2. Check / Auto-install Node.js >= 22.5.0 with node:sqlite
# ---------------------------------------------------------------------------
node_meets_requirement() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1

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

  # Resolve latest Node.js v22.x LTS from nodejs.org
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
    log "Node.js dependency OK: $(node -v) (npm $(npm -v), node:sqlite verified)"
    return 0
  fi

  local current_node="not installed"
  command -v node >/dev/null 2>&1 && current_node="$(node -v 2>/dev/null || echo unknown)"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Node.js check: ${current_node} (requires >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}; would auto-install=$( [[ $AUTO_NODE -eq 1 ]] && echo yes || echo no ))"
    return 0
  fi

  if [[ "$AUTO_NODE" -ne 1 ]]; then
    die "Node.js >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH} with node:sqlite is required (found: ${current_node}). Re-run without --no-auto-node or install Node.js 22+ manually."
  fi

  install_node_22
  node_meets_requirement || die "Node.js installation completed, but node >= v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH} with node:sqlite is still unavailable in PATH."
  log "Node.js ready: $(node -v) (npm $(npm -v))"
}

# ---------------------------------------------------------------------------
# 3. Resolve Target Release Version & Compare Installed Version
# ---------------------------------------------------------------------------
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
    log "Using requested release: ${TAG}"
    return 0
  fi

  log "Checking latest release for ${KDK_REPO}..."
  local api_url="https://api.github.com/repos/${KDK_REPO}/releases/latest"
  TAG="$(curl -fsSL --max-time 15 -H 'Accept: application/vnd.github+json' "$api_url" 2>/dev/null \
    | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"v?[0-9]+\.[0-9]+\.[0-9]+[^"]*"' \
    | head -n 1 \
    | sed -E 's/.*"([^"]+)"$/\1/' || true)"

  # Fallback via HTTP redirect if GitHub API is rate-limited
  if [[ -z "$TAG" ]]; then
    local latest_url
    latest_url="$(curl -fsSLI --max-time 15 -o /dev/null -w '%{url_effective}' "https://github.com/${KDK_REPO}/releases/latest" 2>/dev/null || true)"
    if [[ "$latest_url" =~ /releases/tag/(v?[0-9]+\.[0-9]+\.[0-9]+[^/?#]*) ]]; then
      TAG="${BASH_REMATCH[1]}"
    fi
  fi

  [[ -n "$TAG" ]] || die "Unable to determine latest release tag from GitHub. Pass --version vX.Y.Z or check network connectivity."
  VER="${TAG#v}"
  log "Latest release: ${TAG}"
}

detect_installed_version() {
  INSTALLED_VERSION=""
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
# 4. Download Tarball & Verify SHA-256
# ---------------------------------------------------------------------------
compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    node -e "import('node:crypto').then(async c => { const fs = await import('node:fs'); const h = c.createHash('sha256'); h.update(fs.readFileSync(process.argv[1])); console.log(h.digest('hex')); })" "$file"
  fi
}

download_and_verify() {
  local tarball_name="kestreldock-${VER}.tgz"
  local base_url="https://github.com/${KDK_REPO}/releases/download/${TAG}"
  local tarball_url sums_url
  tarball_url="$(proxy_url "${base_url}/${tarball_name}")"
  sums_url="$(proxy_url "${base_url}/SHA256SUMS.txt")"

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR:-}"' EXIT

  TARBALL_PATH="${TMP_DIR}/${tarball_name}"
  local sums_path="${TMP_DIR}/SHA256SUMS.txt"

  log "Downloading ${tarball_name}..."
  curl -fL --progress-bar "$tarball_url" -o "$TARBALL_PATH"

  log "Downloading SHA256SUMS.txt..."
  curl -fsSL "$sums_url" -o "$sums_path"

  local expected actual
  expected="$(awk -v f="$tarball_name" '{gsub(/^\*/, "", $2); if ($2 == f) { print tolower($1); exit }}' "$sums_path")"
  [[ -n "$expected" ]] || die "Entry '${tarball_name}' not found in SHA256SUMS.txt; aborting."

  actual="$(compute_sha256 "$TARBALL_PATH" | tr '[:upper:]' '[:lower:]')"
  if [[ "$actual" != "$expected" ]]; then
    die "SHA-256 checksum mismatch for ${tarball_name}! expected=${expected} actual=${actual}"
  fi
  log "SHA-256 verified: ${actual}"
}

# ---------------------------------------------------------------------------
# 5. Install Global Package & Verify
# ---------------------------------------------------------------------------
install_kdk_package() {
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
# 6. Optional Service Restart
# ---------------------------------------------------------------------------
restart_services_if_requested() {
  [[ "$RESTART" -eq 1 ]] || return 0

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
ensure_node
resolve_target_version
detect_installed_version

if [[ -n "$INSTALLED_VERSION" ]]; then
  log "Installed version: v${INSTALLED_VERSION} (${INSTALLED_PKG_PATH:-unknown})"
else
  log "Installed version: none"
fi

if [[ "$INSTALLED_VERSION" == "$VER" && "$FORCE" -ne 1 ]]; then
  log "KestrelDock is already at the target version (${TAG}). Use --force to reinstall."
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "[dry-run] Would download kestreldock-${VER}.tgz from ${KDK_REPO} (${TAG}), verify SHA-256, and install globally."
  exit 0
fi

download_and_verify
install_kdk_package
restart_services_if_requested

log "Done! Run 'kdk status' or 'kdk install mcp' to get started."
