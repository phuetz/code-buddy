#!/bin/sh
# Code Buddy — one-command installer
#
#   curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh | sh
#
# What it does (idempotent, never-destructive, no silent sudo):
#   1. Detects your OS/arch (Linux/macOS, x64/arm64).
#   2. Ensures Node.js >= 22.23.4 — uses yours if new enough, otherwise downloads an
#      official Node build into ~/.codebuddy/node (no sudo). It never replaces or
#      removes an existing Node.
#   3. Installs the `@phuetz/code-buddy` npm package globally, falling back to a
#      user-local prefix when the global one needs root (so it never runs sudo
#      behind your back).
#   4. Creates a relocation-safe launcher in ~/.codebuddy/bin. The wrapper has
#      no checkout-specific absolute path and takes precedence over stale
#      launchers elsewhere on PATH.
#   5. Points you at `buddy onboard` (setup wizard) and `buddy login` (ChatGPT
#      OAuth, $0 marginal cost).
#
# Everything is overridable with env vars (see the block below). POSIX sh only.
set -eu

# --------------------------------------------------------------------------
# Configuration (override via environment)
# --------------------------------------------------------------------------
PACKAGE="${CODEBUDDY_PACKAGE:-@phuetz/code-buddy}"
if [ -n "${CODEBUDDY_MIN_NODE_VERSION:-}" ]; then
  MIN_NODE_VERSION="${CODEBUDDY_MIN_NODE_VERSION#>=}"
  MIN_NODE_VERSION="${MIN_NODE_VERSION#v}"
elif [ -n "${CODEBUDDY_MIN_NODE_MAJOR:-}" ]; then
  _raw_min="${CODEBUDDY_MIN_NODE_MAJOR#>=}"
  _raw_min="${_raw_min#v}"
  case "$_raw_min" in
    *.*) MIN_NODE_VERSION="$_raw_min" ;;
    *)   MIN_NODE_VERSION="${_raw_min}.0.0" ;;
  esac
else
  MIN_NODE_VERSION="22.23.4"
fi
MIN_NODE_MAJOR="${CODEBUDDY_MIN_NODE_MAJOR:-${MIN_NODE_VERSION%%.*}}"
NODE_VERSION="${CODEBUDDY_NODE_VERSION:-22.23.4}"
NODE_DIST_BASE="${CODEBUDDY_NODE_DIST:-https://nodejs.org/dist}"
CODEBUDDY_HOME="${CODEBUDDY_HOME:-$HOME/.codebuddy}"
NODE_DIR="$CODEBUDDY_HOME/node"
NPM_GLOBAL_DIR="$CODEBUDDY_HOME/npm-global"
MANAGED_BIN_DIR="$CODEBUDDY_HOME/bin"

# Populated by detect_platform()
NODE_OS=""
NODE_ARCH=""
# Temp dir for downloads (cleaned on exit)
WORKDIR=""

# --------------------------------------------------------------------------
# Pretty output
# --------------------------------------------------------------------------
if [ -t 1 ]; then
  C_BOLD=$(printf '\033[1m')
  C_GREEN=$(printf '\033[32m')
  C_YELLOW=$(printf '\033[33m')
  C_RED=$(printf '\033[31m')
  C_DIM=$(printf '\033[2m')
  C_RESET=$(printf '\033[0m')
else
  C_BOLD='' C_GREEN='' C_YELLOW='' C_RED='' C_DIM='' C_RESET=''
fi

info() { printf '%s\n' "$*"; }
step() { printf '%s->%s %s\n' "$C_BOLD" "$C_RESET" "$*"; }
ok()   { printf '%s[ok]%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%swarning:%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

have() { command -v "$1" >/dev/null 2>&1; }

cleanup() {
  # Only ever removes our own mktemp scratch dir — never user data.
  if [ -n "$WORKDIR" ] && [ -d "$WORKDIR" ]; then
    rm -rf "$WORKDIR"
  fi
}
trap cleanup EXIT INT TERM

# --------------------------------------------------------------------------
# Download helpers (curl or wget, whichever exists)
# --------------------------------------------------------------------------
download_to() { # <url> <dest>
  if have curl; then
    curl -fsSL "$1" -o "$2"
  elif have wget; then
    wget -qO "$2" "$1"
  else
    die "need 'curl' or 'wget' to download files"
  fi
}

fetch_stdout() { # <url>
  if have curl; then
    curl -fsSL "$1"
  elif have wget; then
    wget -qO- "$1"
  else
    return 1
  fi
}

sha256_of() { # <file> -> prints hex digest, or non-zero if no tool
  if have sha256sum; then
    _hash_output=$(sha256sum "$1") || return 1
  elif have shasum; then
    _hash_output=$(shasum -a 256 "$1") || return 1
  else
    return 1
  fi
  printf '%s\n' "$_hash_output" | awk '{print $1}'
}

# --------------------------------------------------------------------------
# Platform detection
# --------------------------------------------------------------------------
detect_platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Linux)  NODE_OS="linux" ;;
    Darwin) NODE_OS="darwin" ;;
    *)
      die "unsupported OS '$os'. Code Buddy installs on Linux and macOS.
On Windows, use WSL2, or install via npm: npm install -g $PACKAGE"
      ;;
  esac
  case "$arch" in
    x86_64|amd64)   NODE_ARCH="x64" ;;
    aarch64|arm64)  NODE_ARCH="arm64" ;;
    armv7l)         NODE_ARCH="armv7l" ;;
    *)
      die "unsupported CPU architecture '$arch'.
Install Node.js >= $MIN_NODE_VERSION manually, then: npm install -g $PACKAGE"
      ;;
  esac
  info "${C_DIM}Platform: $NODE_OS/$NODE_ARCH${C_RESET}"
}

# --------------------------------------------------------------------------
# Node.js
# --------------------------------------------------------------------------
node_version_of() { # <node-binary> -> prints X.Y.Z version, empty on failure
  _v=$("$1" --version 2>/dev/null) || return 1
  _v=${_v#v}
  _v=${_v%%[-+]*}
  [ -n "$_v" ] || return 1
  printf '%s' "$_v"
}

node_major_of() { # <node-binary> -> prints major version, empty on failure
  _v=$(node_version_of "$1") || return 1
  printf '%s' "${_v%%.*}"
}

version_at_least() { # <have-version> <min-version> -> 0 if have >= min
  _have_v=${1#>=}
  _have_v=${_have_v#v}
  _have_v=${_have_v%%[-+]*}
  _min_v=${2#>=}
  _min_v=${_min_v#v}
  _min_v=${_min_v%%[-+]*}

  [ -n "$_have_v" ] && [ -n "$_min_v" ] || return 1

  _h_maj=${_have_v%%.*}
  _h_rest=${_have_v#"$_h_maj"}
  _h_rest=${_h_rest#.}
  _h_min=${_h_rest%%.*}
  _h_rest=${_h_rest#"$_h_min"}
  _h_rest=${_h_rest#.}
  _h_pat=${_h_rest%%.*}

  _m_maj=${_min_v%%.*}
  _m_rest=${_min_v#"$_m_maj"}
  _m_rest=${_m_rest#.}
  _m_min=${_m_rest%%.*}
  _m_rest=${_m_rest#"$_m_min"}
  _m_rest=${_m_rest#.}
  _m_pat=${_m_rest%%.*}

  [ -n "$_h_maj" ] && [ -n "$_m_maj" ] || return 1
  _h_min=${_h_min:-0}
  _h_pat=${_h_pat:-0}
  _m_min=${_m_min:-0}
  _m_pat=${_m_pat:-0}

  case "$_h_maj.$_h_min.$_h_pat.$_m_maj.$_m_min.$_m_pat" in
    *[!0-9.]*) return 1 ;;
  esac

  if [ "$_h_maj" -gt "$_m_maj" ] 2>/dev/null; then return 0; fi
  if [ "$_h_maj" -lt "$_m_maj" ] 2>/dev/null; then return 1; fi
  if [ "$_h_min" -gt "$_m_min" ] 2>/dev/null; then return 0; fi
  if [ "$_h_min" -lt "$_m_min" ] 2>/dev/null; then return 1; fi
  [ "$_h_pat" -ge "$_m_pat" ] 2>/dev/null
}

node_version_at_least() { # <node-binary> <min-version>
  _nv=$(node_version_of "$1") || return 1
  version_at_least "$_nv" "$2"
}

# Adds our bundled Node to PATH (this process) if it exists and looks good.
prepend_local_node() {
  if [ -x "$NODE_DIR/bin/node" ] && node_version_at_least "$NODE_DIR/bin/node" "$MIN_NODE_VERSION"; then
    PATH="$NODE_DIR/bin:$PATH"
    export PATH
  fi
}

install_node_local() {
  step "Installing Node.js v$NODE_VERSION into $NODE_DIR (no sudo)..."

  # Already present and healthy? Stay idempotent — don't re-download.
  if [ -x "$NODE_DIR/bin/node" ]; then
    _have=$(node_version_of "$NODE_DIR/bin/node" || printf '')
    if [ -n "$_have" ] && version_at_least "$_have" "$MIN_NODE_VERSION"; then
      ok "Reusing existing $NODE_DIR (Node $("$NODE_DIR/bin/node" --version))"
      prepend_local_node
      return 0
    fi
  fi

  _tarball="node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}.tar.gz"
  _url="${NODE_DIST_BASE}/v${NODE_VERSION}/${_tarball}"

  WORKDIR=$(mktemp -d 2>/dev/null || mktemp -d -t codebuddy) \
    || die "could not create a temporary directory"

  step "Downloading $_url"
  download_to "$_url" "$WORKDIR/$_tarball" \
    || die "download failed. Check connectivity, or set CODEBUDDY_NODE_VERSION to an available release."

  # Require the checksum manifest and a working hash tool before extraction.
  _shasums=$(fetch_stdout "${NODE_DIST_BASE}/v${NODE_VERSION}/SHASUMS256.txt" 2>/dev/null) \
    || die "could not fetch SHASUMS256.txt; cannot verify $_tarball. Aborting."
  _expected=$(printf '%s\n' "$_shasums" | awk -v f="$_tarball" '$2 == f {print $1}')
  [ -n "$_expected" ] || die "SHASUMS256.txt has no checksum for $_tarball. Aborting."
  _actual=$(sha256_of "$WORKDIR/$_tarball") \
    || die "sha256 calculation failed or no sha256 tool found. Aborting."
  [ "$_actual" = "$_expected" ] \
    || die "checksum mismatch for $_tarball (expected $_expected, got $_actual). Aborting."
  ok "Checksum verified"

  step "Extracting..."
  tar -xzf "$WORKDIR/$_tarball" -C "$WORKDIR" \
    || die "extraction failed (is 'tar' installed?)"

  _extracted="$WORKDIR/node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}"
  [ -d "$_extracted" ] || die "unexpected archive layout in $_tarball"

  mkdir -p "$NODE_DIR"
  # Copy contents into NODE_DIR (never rm the destination first).
  cp -R "$_extracted/." "$NODE_DIR/" || die "could not install Node into $NODE_DIR"

  prepend_local_node
  persist_path "$NODE_DIR/bin"
  ok "Node.js v$NODE_VERSION installed"
}

ensure_node() {
  prepend_local_node
  if have node; then
    _ver=$(node_version_of "$(command -v node)" || printf '')
    if [ -n "$_ver" ] && version_at_least "$_ver" "$MIN_NODE_VERSION"; then
      if have npm; then
        ok "Node.js $(node --version) and npm $(npm --version) found"
        return 0
      fi
      warn "Node.js is present but 'npm' is missing — provisioning a self-contained Node."
    else
      warn "Node.js v${_ver:-?} found, but Code Buddy needs >= $MIN_NODE_VERSION. Leaving it untouched and installing a private copy."
    fi
  else
    info "Node.js not found — installing a private copy for Code Buddy."
  fi
  install_node_local
  if ! have node || ! have npm || ! node_version_at_least "$(command -v node)" "$MIN_NODE_VERSION"; then
    die "Node.js/npm still unavailable after install. Please install Node.js >= $MIN_NODE_VERSION and re-run."
  fi
}

# --------------------------------------------------------------------------
# PATH persistence (append-only, idempotent)
# --------------------------------------------------------------------------
persist_path() { # <bin-dir>
  _bindir="$1"
  _marker="# added by Code Buddy installer"
  _line="export PATH=\"$_bindir:\$PATH\""
  _written=0
  for _rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do
    [ -f "$_rc" ] || continue
    if grep -qF "$_bindir" "$_rc" 2>/dev/null; then
      _written=1
      continue
    fi
    printf '\n%s\n%s\n' "$_marker" "$_line" >> "$_rc"
    info "${C_DIM}Added $_bindir to PATH in $_rc${C_RESET}"
    _written=1
  done
  if [ "$_written" -eq 0 ]; then
    # No shell rc existed — create ~/.profile rather than guessing.
    printf '\n%s\n%s\n' "$_marker" "$_line" >> "$HOME/.profile"
    info "${C_DIM}Created $HOME/.profile with $_bindir on PATH${C_RESET}"
  fi
}

# --------------------------------------------------------------------------
# Code Buddy package
# --------------------------------------------------------------------------
writable_npm_prefix() {
  _p=$(npm config get prefix 2>/dev/null) || return 1
  [ -n "$_p" ] || return 1
  if [ -w "$_p" ] || { [ -d "$_p/lib" ] && [ -w "$_p/lib" ]; }; then
    printf '%s' "$_p"
    return 0
  fi
  return 1
}

install_managed_launcher() { # <npm-prefix>
  _prefix="$1"
  _npm_launcher="$_prefix/bin/buddy"
  _package_link="$MANAGED_BIN_DIR/.code-buddy-package"
  _launcher="$MANAGED_BIN_DIR/buddy"
  _marker="# Code Buddy package-relative launcher"

  [ -e "$_npm_launcher" ] || [ -L "$_npm_launcher" ] \
    || die "npm installed $PACKAGE but did not expose $_npm_launcher"

  # npm's POSIX global bin is a symlink to the package entry point. Resolve it
  # once at install time, then keep the wrapper itself independent of that
  # machine-specific absolute path.
  _installed_entry=$(node -e \
    'const fs = require("node:fs"); process.stdout.write(fs.realpathSync(process.argv[1]).replace(/\\/g, "/"));' \
    "$_npm_launcher") \
    || die "could not resolve the installed buddy entry point at $_npm_launcher"
  case "$_installed_entry" in
    */dist/index.js) _entry=dist/index.js ;;
    */dist/cli-boot.js) _entry=dist/cli-boot.js ;;
    *) die "unexpected buddy entry point: $_installed_entry" ;;
  esac
  _package_root=${_installed_entry%/$_entry}

  mkdir -p "$MANAGED_BIN_DIR"
  if [ -e "$_package_link" ] && [ ! -L "$_package_link" ]; then
    die "refusing to replace non-symlink $_package_link"
  fi
  if [ -e "$_launcher" ] && ! grep -qF "$_marker" "$_launcher" 2>/dev/null; then
    die "refusing to replace unmanaged launcher $_launcher"
  fi

  # Both ends must be canonical: the package root already is (realpathSync
  # above) and the managed bin dir may sit behind a symlink of a different
  # depth (macOS /var -> /private/var), which would shift every "..".
  _relative_package=$(node -e \
    'const fs = require("node:fs"); const path = require("node:path"); process.stdout.write((path.relative(fs.realpathSync(process.argv[1]), process.argv[2]) || ".").replace(/\\/g, "/"));' \
    "$MANAGED_BIN_DIR" "$_package_root") \
    || die "could not compute a package-relative launcher target"
  case "$_relative_package" in
    /*) die "refusing absolute package link target: $_relative_package" ;;
  esac

  _package_tmp="$_package_link.$$"
  _launcher_tmp="$_launcher.$$"
  ln -s "$_relative_package" "$_package_tmp" \
    || die "could not stage package link in $MANAGED_BIN_DIR"
  printf '%s\n' \
    '#!/bin/sh' \
    "$_marker" \
    'set -eu' \
    'BUDDY_BIN_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)' \
    "exec node \"\$BUDDY_BIN_DIR/.code-buddy-package/$_entry\" \"\$@\"" \
    > "$_launcher_tmp" \
    || die "could not stage launcher in $MANAGED_BIN_DIR"
  chmod 755 "$_launcher_tmp"
  mv -f "$_package_tmp" "$_package_link"
  mv -f "$_launcher_tmp" "$_launcher"

  PATH="$MANAGED_BIN_DIR:$PATH"
  export PATH
  persist_path "$MANAGED_BIN_DIR"
  ok "Managed launcher installed at $_launcher (package-relative)"
}

install_codebuddy() {
  step "Installing $PACKAGE..."
  if _prefix=$(writable_npm_prefix); then
    info "${C_DIM}npm global prefix: $_prefix${C_RESET}"
    npm install -g "$PACKAGE" || die "'npm install -g $PACKAGE' failed"
  else
    info "Global npm prefix needs root — installing into a user-local prefix instead (no sudo)."
    _prefix="$NPM_GLOBAL_DIR"
    mkdir -p "$NPM_GLOBAL_DIR"
    npm install -g --prefix "$NPM_GLOBAL_DIR" "$PACKAGE" \
      || die "'npm install -g --prefix $NPM_GLOBAL_DIR $PACKAGE' failed"
    PATH="$NPM_GLOBAL_DIR/bin:$PATH"
    export PATH
    persist_path "$NPM_GLOBAL_DIR/bin"
  fi
  install_managed_launcher "$_prefix"
  ok "$PACKAGE installed"
}

# Detect a reachable local Ollama so we can surface the $0 path first.
detect_ollama() {
  _oh="${OLLAMA_HOST:-http://localhost:11434}"
  case "$_oh" in
    http://*|https://*) : ;;
    *) _oh="http://$_oh" ;;
  esac
  have curl || return 1
  curl -fsS --max-time 2 "$_oh/api/tags" >/dev/null 2>&1
}

# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------
main() {
  printf '%s\n' "${C_BOLD}Code Buddy installer${C_RESET}"
  info "${C_DIM}source-available multi-provider AI coding agent${C_RESET}"
  info ""

  detect_platform
  ensure_node
  install_codebuddy

  info ""
  if have buddy; then
    ok "Installed: $(buddy --version 2>/dev/null || printf 'buddy')"
  else
    warn "'buddy' is not on your PATH in THIS shell yet."
    info "Open a new terminal (or 'source ~/.profile'), then run the commands below."
  fi

  info ""
  printf '%s\n' "${C_BOLD}Get started — no API key, no env var to edit${C_RESET}"
  # The demo is provider-backed: it needs a signed-in ChatGPT account or a
  # reachable Ollama with an installed model. Keep the first printed command
  # honest so a fresh machine does not hit a surprising provider error.
  if detect_ollama; then
    ok "Local Ollama detected — use the free path (no API key):"
    info "    ${C_BOLD}buddy try${C_RESET}         — 60-second demo using an installed Ollama model"
    info "    ${C_BOLD}buddy onboard${C_RESET}     — save Ollama as your default (interactive)"
    info ""
    info "  ${C_DIM}Prefer a hosted brain? ${C_RESET}${C_BOLD}buddy login${C_RESET}${C_DIM} — ChatGPT Plus/Pro OAuth, \$0 marginal cost.${C_RESET}"
  else
    info "  1. ${C_BOLD}buddy login${C_RESET}     — sign in with ChatGPT Plus/Pro (OAuth, \$0 marginal cost)"
    info "  2. ${C_BOLD}buddy try${C_RESET}       — run the 60-second demo after login"
    info "     ${C_DIM}...or install Ollama (https://ollama.com), run 'ollama serve', then 'ollama pull qwen3:8b'.${C_RESET}"
    info "  3. ${C_BOLD}buddy onboard${C_RESET}   — interactive setup for the local or API path"
    info "  4. ${C_BOLD}buddy${C_RESET}           — start chatting after a provider is configured"
  fi
  info "  ${C_DIM}Not sure you're ready? ${C_RESET}${C_BOLD}buddy doctor${C_RESET}${C_DIM} (add --fix to auto-configure a running Ollama).${C_RESET}"
  info ""
  info "${C_DIM}Full guide: https://github.com/phuetz/code-buddy/blob/main/docs/install.md${C_RESET}"
}

main "$@"
