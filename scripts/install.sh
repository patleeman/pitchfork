#!/bin/sh
# Pitchfork zero-friction installer (POSIX sh, no bashisms).
# Usage:
#   curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh
#   sh install.sh --version v0.1.0 --prefix "$HOME/.local"
#   PITCHFORK_RELEASE_BASE_URL="file:///path/to/release" sh install.sh --version v0.1.0 --dry-run
set -eu

VERSION="latest"
PREFIX="${HOME}/.local"
DRY_RUN=0
SKIP_TUI=0
NO_SETUP=0
NO_NODE_INSTALL=0
START_DAEMON="auto"
INSTALL_DESKTOP=0
ASSUME_YES="${PITCHFORK_YES:-0}"
BASE_URL="${PITCHFORK_RELEASE_BASE_URL:-}"
NODE_BASE_URL="${PITCHFORK_NODE_BASE_URL:-https://nodejs.org/dist/latest-v24.x/}"
NODE_DIR="${PITCHFORK_NODE_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/pitchfork/node}"
REPO="${PITCHFORK_REPO:-patleeman/pitchfork}"
STAGE=""
INSTALL_TMP=""
NODE_TMP=""
NODE_BACKUP=""
DESKTOP_TMP=""
CLEANUP_DONE=0
RESTORE_FAILED=0
TX_ACTIVE=0
TX_COMMITTED=0
CREATED_PREFIX=0
CREATED_BIN=0
CREATED_LIB=0
MOVED_LIB=0
MOVED_FK=0
MOVED_FKD=0
MOVED_RUNNER=0
MOVED_REX=0
MANAGED_NODE_BIN=""
NODE_SOURCE=""
NODE_MAJOR=0

NL="$(printf '\nx')"
NL="${NL%x}"

usage() {
  cat <<'EOF'
Usage: sh install.sh [OPTIONS]
  --version VERSION   Release tag to install (default: latest)
  --prefix DIR        Install root (default: $HOME/.local)
  --dry-run           Print the install plan and exit without downloading
  --skip-tui          Install only the fk/fkd CLI, skip the fk-rex TUI
  --no-setup          Skip automatic 'fk setup --auto' harness detection
  --no-node-install   Fail instead of downloading Node 24 LTS if missing or < 24
  --start             Start fkd and verify 'fk daemon status' after install
  --no-start          Do not auto-start fkd after install (even in interactive TTY)
  --install-desktop   Also download the matching Desktop bundle (.dmg / .AppImage)
  --yes, -y           Run non-interactively (never prompt; auto-accept defaults)
  --help              Show this help
Environment:
  PITCHFORK_REPO              GitHub repository slug (default: patleeman/pitchfork)
  PITCHFORK_RELEASE_BASE_URL  Override the download base URL (file:// or
                              http(s)://). Requires an explicit --version.
  PITCHFORK_NODE_BASE_URL     Override the Node 24 dist base URL (default:
                              https://nodejs.org/dist/latest-v24.x/)
  PITCHFORK_NODE_DIR          Override the managed Node 24 install directory
                              (default: $XDG_DATA_HOME/pitchfork/node)
  PITCHFORK_YES               Set to 1 to run non-interactively (same as --yes)
EOF
}

is_valid_semver_tag() {
  # Strictly validate a single-line SemVer 2.0 tag prefixed with "v".
  case "$1" in
    ""|*"$NL"*|*[[:space:]]*) return 1 ;;
  esac
  awk -v s="$1" 'BEGIN { exit !(s ~ /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?$/) }'
}

is_valid_repo_slug() {
  case "$1" in
    ""|*"$NL"*|*[[:space:]]*) return 1 ;;
  esac
  awk -v s="$1" 'BEGIN { exit !(s ~ /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/) }'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      if [ $# -lt 2 ]; then
        echo "install.sh: --version requires a value" >&2
        exit 2
      fi
      VERSION="$2"
      shift 2
      ;;
    --prefix)
      if [ $# -lt 2 ]; then
        echo "install.sh: --prefix requires a value" >&2
        exit 2
      fi
      PREFIX="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-tui)
      SKIP_TUI=1
      shift
      ;;
    --no-setup)
      NO_SETUP=1
      shift
      ;;
    --no-node-install)
      NO_NODE_INSTALL=1
      shift
      ;;
    --start)
      START_DAEMON="yes"
      shift
      ;;
    --no-start)
      START_DAEMON="no"
      shift
      ;;
    --install-desktop)
      INSTALL_DESKTOP=1
      shift
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$PREFIX" ]; then
  echo "install.sh: --prefix must not be empty" >&2
  exit 2
fi

if [ -z "$NODE_DIR" ]; then
  echo "install.sh: PITCHFORK_NODE_DIR must not be empty" >&2
  exit 2
fi

if ! is_valid_repo_slug "$REPO"; then
  echo "install.sh: invalid PITCHFORK_REPO: $REPO (expected owner/name)" >&2
  exit 2
fi
REPO_URL="https://github.com/${REPO}"

if [ "$VERSION" != "latest" ]; then
  case "$VERSION" in
    *"$NL"*)
      echo "install.sh: invalid --version (contains newline)" >&2
      exit 2
      ;;
    v*) ;;
    *) VERSION="v${VERSION}" ;;
  esac
  if ! is_valid_semver_tag "$VERSION"; then
    echo "install.sh: invalid --version: $VERSION (expected latest or vX.Y.Z SemVer 2.0)" >&2
    exit 2
  fi
fi

# --- Detect OS / arch (fail closed on unsupported platforms) ---
OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *)
    echo "install.sh: unsupported OS: $OS" >&2
    exit 1
    ;;
esac
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x86_64" ;;
  *)
    echo "install.sh: unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

if [ -n "$BASE_URL" ]; then
  case "$BASE_URL" in
    https://*|http://*|file://*) ;;
    *)
      echo "install.sh: unsupported PITCHFORK_RELEASE_BASE_URL scheme (expected https://, http://, or file://)" >&2
      exit 1
      ;;
  esac
  case "$BASE_URL" in
    */) ;;
    *) BASE_URL="${BASE_URL}/" ;;
  esac
  if [ "$VERSION" = "latest" ]; then
    echo "install.sh: --version vX.Y.Z is required when PITCHFORK_RELEASE_BASE_URL is set" >&2
    exit 2
  fi
fi

case "$NODE_BASE_URL" in
  https://*|http://*|file://*) ;;
  *)
    echo "install.sh: unsupported PITCHFORK_NODE_BASE_URL scheme (expected https://, http://, or file://)" >&2
    exit 1
    ;;
esac
case "$NODE_BASE_URL" in
  */) ;;
  *) NODE_BASE_URL="${NODE_BASE_URL}/" ;;
esac

if [ "$OS" = "darwin" ]; then
  if [ "$ARCH" = "arm64" ]; then
    REX_TARGET="aarch64-apple-darwin"
    NODE_DIST_ARCH="arm64"
  else
    REX_TARGET="x86_64-apple-darwin"
    NODE_DIST_ARCH="x64"
  fi
  NODE_DIST_OS="darwin"
else
  if [ "$ARCH" = "arm64" ]; then
    REX_TARGET="aarch64-unknown-linux-gnu"
    NODE_DIST_ARCH="arm64"
  else
    REX_TARGET="x86_64-unknown-linux-gnu"
    NODE_DIST_ARCH="x64"
  fi
  NODE_DIST_OS="linux"
fi

node_major_of() {
  # $1 = path or command name for node binary
  if [ ! -x "$1" ] && ! command -v "$1" >/dev/null 2>&1; then
    printf '%s' "0"
    return 0
  fi
  MAJOR="$("$1" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  case "$MAJOR" in
    ''|*[!0-9]*) MAJOR=0 ;;
  esac
  printf '%s' "$MAJOR"
}

detect_node() {
  NODE_SOURCE="missing"
  NODE_MAJOR=0
  MANAGED_NODE_BIN=""
  if command -v node >/dev/null 2>&1; then
    SYS_MAJOR="$(node_major_of node)"
    NODE_MAJOR="$SYS_MAJOR"
    if [ "$SYS_MAJOR" -ge 24 ]; then
      NODE_SOURCE="system"
      return 0
    fi
  fi
  if [ -x "${NODE_DIR}/bin/node" ]; then
    MGD_MAJOR="$(node_major_of "${NODE_DIR}/bin/node")"
    if [ "$MGD_MAJOR" -ge 24 ]; then
      NODE_SOURCE="managed"
      NODE_MAJOR="$MGD_MAJOR"
      MANAGED_NODE_BIN="${NODE_DIR}/bin/node"
      return 0
    fi
  fi
}

compute_names() {
  CLI_STEM="pitchfork-cli-${OS}-${ARCH}-${VERSION}"
  CLI_ARCHIVE="${CLI_STEM}.tar.gz"
  REX_ARCHIVE="fk-rex-${REX_TARGET}-${VERSION}.tar.gz"
  DESKTOP_ASSET=""
  DESKTOP_DEST=""
  if [ "$OS" = "darwin" ] && [ "$ARCH" = "arm64" ]; then
    DESKTOP_ASSET="Pitchfork-${VERSION}.dmg"
    DESKTOP_DEST="${HOME}/Downloads/${DESKTOP_ASSET}"
  elif [ "$OS" = "linux" ] && [ "$ARCH" = "x86_64" ]; then
    DESKTOP_ASSET="Pitchfork-${VERSION}-linux-x86_64.AppImage"
    DESKTOP_DEST="${PREFIX}/bin/pitchfork-desktop"
  fi
}

resolve_should_start() {
  case "$START_DAEMON" in
    yes) SHOULD_START=1 ;;
    no) SHOULD_START=0 ;;
    auto)
      if [ "$ASSUME_YES" != "1" ] && [ -t 0 ] && [ -t 1 ]; then
        SHOULD_START=1
      else
        SHOULD_START=0
      fi
      ;;
  esac
}

detect_node
resolve_should_start

if [ "$DRY_RUN" = "1" ]; then
  if [ -z "$BASE_URL" ]; then
    if [ "$VERSION" = "latest" ]; then
      BASE_URL="${REPO_URL}/releases/latest/download/"
    else
      BASE_URL="${REPO_URL}/releases/download/${VERSION}/"
    fi
  fi
  compute_names
  echo "Dry run: no downloads, no files installed."
  echo "  OS/arch:    ${OS}/${ARCH}"
  echo "  Version:    ${VERSION}"
  echo "  Base URL:   ${BASE_URL}"
  if [ "$NODE_SOURCE" = "system" ]; then
    echo "  Node.js:    system (major ${NODE_MAJOR})"
  elif [ "$NODE_SOURCE" = "managed" ]; then
    echo "  Node.js:    managed at ${NODE_DIR} (major ${NODE_MAJOR})"
  elif [ "$NO_NODE_INSTALL" = "1" ]; then
    echo "  Node.js:    missing or < 24 (found major ${NODE_MAJOR}; would fail due to --no-node-install)"
  else
    echo "  Node.js:    would install Node 24 LTS (${NODE_DIST_OS}-${NODE_DIST_ARCH}) into ${NODE_DIR}"
  fi
  echo "  CLI:        ${BASE_URL}${CLI_ARCHIVE}"
  if [ "$SKIP_TUI" != "1" ]; then
    echo "  TUI:        ${BASE_URL}${REX_ARCHIVE}"
  else
    echo "  TUI:        skipped (--skip-tui)"
  fi
  if [ "$INSTALL_DESKTOP" = "1" ]; then
    if [ -n "$DESKTOP_ASSET" ]; then
      echo "  Desktop:    ${BASE_URL}${DESKTOP_ASSET} -> ${DESKTOP_DEST}"
    else
      echo "  Desktop:    unavailable for ${OS}/${ARCH} (macOS arm64 and linux/x86_64 only)"
    fi
  fi
  echo "  Prefix:     ${PREFIX}"
  if [ "$NO_SETUP" != "1" ]; then
    echo "  Setup:      ${PREFIX}/bin/fk setup --auto (detect installed harnesses)"
  else
    echo "  Setup:      skipped (--no-setup)"
  fi
  if [ "$SHOULD_START" = "1" ]; then
    echo "  Start:      ${PREFIX}/bin/fk daemon start && fk daemon status"
  else
    echo "  Start:      skipped"
  fi
  echo "  Checksums:  ${BASE_URL}SHA256SUMS.txt (verified before install)"
  echo "  Next steps: fk --demo / fk setup"
  exit 0
fi

# --- Preflight required tools ---
for TOOL in tar awk grep sed tr find basename; do
  if ! command -v "$TOOL" >/dev/null 2>&1; then
    echo "install.sh: required tool not found in PATH: $TOOL" >&2
    exit 1
  fi
done

if [ "$NODE_SOURCE" = "missing" ] && [ "$NO_NODE_INSTALL" = "1" ]; then
  echo "install.sh: node >= 24 is required (found major version: ${NODE_MAJOR})" >&2
  echo "Install Node 24 (e.g. 'brew install node@24', 'fnm install 24', or 'nvm install 24') or re-run without --no-node-install." >&2
  exit 1
fi

restore_target() {
  # $1 = backup path, $2 = destination path, $3 = "-f" or ""
  # Drive rollback directly from backup files on disk so a signal arriving
  # right after a backup mv cannot skip restoring that target.
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    return 0
  fi
  if [ -n "$3" ]; then
    if ! mv -f -- "$1" "$2"; then
      echo "install.sh: failed to restore backup $1 -> $2" >&2
      RESTORE_FAILED=1
    fi
  else
    if ! mv -- "$1" "$2"; then
      echo "install.sh: failed to restore backup $1 -> $2" >&2
      RESTORE_FAILED=1
    fi
  fi
}

rollback_install() {
  # Remove any newly placed targets (clearing flags as we go), then restore
  # all backups present on disk. Preserve backups if any restore fails.
  if [ "$MOVED_REX" = "1" ]; then
    rm -f -- "${PREFIX}/bin/fk-rex" || true
    MOVED_REX=0
  fi
  if [ "$MOVED_RUNNER" = "1" ]; then
    rm -f -- "${PREFIX}/bin/fk-runner" || true
    MOVED_RUNNER=0
  fi
  if [ "$MOVED_FKD" = "1" ]; then
    rm -f -- "${PREFIX}/bin/fkd" || true
    MOVED_FKD=0
  fi
  if [ "$MOVED_FK" = "1" ]; then
    rm -f -- "${PREFIX}/bin/fk" || true
    MOVED_FK=0
  fi
  if [ "$MOVED_LIB" = "1" ]; then
    rm -rf -- "${PREFIX}/lib/pitchfork" || true
    MOVED_LIB=0
  fi

  BACKUP_DIR="${INSTALL_TMP}/backup"
  restore_target "${BACKUP_DIR}/bin/fk-rex" "${PREFIX}/bin/fk-rex" "-f"
  restore_target "${BACKUP_DIR}/bin/fk-runner" "${PREFIX}/bin/fk-runner" "-f"
  restore_target "${BACKUP_DIR}/bin/fkd" "${PREFIX}/bin/fkd" "-f"
  restore_target "${BACKUP_DIR}/bin/fk" "${PREFIX}/bin/fk" "-f"
  restore_target "${BACKUP_DIR}/lib/pitchfork" "${PREFIX}/lib/pitchfork" ""
}

cleanup() {
  if [ "$CLEANUP_DONE" -eq 1 ]; then
    return 0
  fi
  CLEANUP_DONE=1
  trap - EXIT INT TERM HUP

  if [ "$TX_ACTIVE" = "1" ] && [ "$TX_COMMITTED" = "0" ] && [ -n "${INSTALL_TMP:-}" ]; then
    rollback_install
  fi
  if [ -n "${NODE_BACKUP:-}" ] && { [ -e "$NODE_BACKUP" ] || [ -L "$NODE_BACKUP" ]; }; then
    if [ -e "$NODE_DIR" ] || [ -L "$NODE_DIR" ]; then
      rm -rf -- "$NODE_DIR"
    fi
    if mv -- "$NODE_BACKUP" "$NODE_DIR"; then
      NODE_BACKUP=""
    else
      echo "install.sh: failed to restore previous Node.js from ${NODE_BACKUP}" >&2
    fi
  fi
  if [ -n "${DESKTOP_TMP:-}" ] && [ -e "$DESKTOP_TMP" ]; then
    rm -f -- "$DESKTOP_TMP"
  fi
  if [ -n "${NODE_TMP:-}" ] && [ -d "$NODE_TMP" ]; then
    rm -rf "$NODE_TMP"
  fi
  if [ -n "${STAGE:-}" ] && [ -d "$STAGE" ]; then
    rm -rf "$STAGE"
  fi
  if [ "$RESTORE_FAILED" -eq 1 ] && [ -n "${INSTALL_TMP:-}" ]; then
    rm -rf "${INSTALL_TMP}/stage"
    echo "install.sh: rollback could not restore all targets; backups preserved at ${INSTALL_TMP}/backup" >&2
    return 0
  fi
  if [ -n "${INSTALL_TMP:-}" ] && [ -d "$INSTALL_TMP" ]; then
    rm -rf "$INSTALL_TMP"
  fi
  if [ "$TX_ACTIVE" = "1" ] && [ "$TX_COMMITTED" = "0" ]; then
    if [ "$CREATED_BIN" = "1" ]; then rmdir "${PREFIX}/bin" 2>/dev/null || true; fi
    if [ "$CREATED_LIB" = "1" ]; then rmdir "${PREFIX}/lib" 2>/dev/null || true; fi
    if [ "$CREATED_PREFIX" = "1" ]; then rmdir "${PREFIX}" 2>/dev/null || true; fi
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/pitchfork-install.XXXXXX")"

fetch() {
  # $1 = URL, $2 = destination file. Supports file://, curl, and wget.
  case "$1" in
    file://*)
      SRC_PATH="${1#file://}"
      if [ ! -f "$SRC_PATH" ]; then
        echo "install.sh: local file not found: $SRC_PATH" >&2
        return 1
      fi
      cp -- "$SRC_PATH" "$2"
      ;;
    https://*|http://*)
      if command -v curl >/dev/null 2>&1; then
        curl -fsSL -o "$2" -- "$1"
      elif command -v wget >/dev/null 2>&1; then
        wget -q -O "$2" -- "$1"
      else
        echo "install.sh: neither curl nor wget found in PATH" >&2
        return 1
      fi
      ;;
    *)
      echo "install.sh: unsupported download URL: $1" >&2
      return 1
      ;;
  esac
}

verify_checksum() {
  # $1 = archive file, $2 = expected lowercase 64-hex digest
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum -- "$1" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 -- "$1" | awk '{print tolower($1)}')"
  else
    echo "install.sh: neither sha256sum nor shasum found in PATH" >&2
    exit 1
  fi
  if [ "$ACTUAL" != "$2" ]; then
    echo "install.sh: SHA-256 mismatch for $1 (expected $2, got $ACTUAL)" >&2
    exit 1
  fi
}

validate_tarball_paths() {
  # $1 = tarball path. Reject empty archives, absolute paths, parent traversal
  # segments, and backslashes before extracting anything.
  TAR_PATH="$1"
  ENTRIES="$(tar -tzf "$TAR_PATH")" || {
    echo "install.sh: failed to list archive entries for $TAR_PATH" >&2
    exit 1
  }
  if [ -z "$ENTRIES" ]; then
    echo "install.sh: archive is empty: $TAR_PATH" >&2
    exit 1
  fi
  BAD_PATH="$(printf '%s\n' "$ENTRIES" | awk '
    {
      if ($0 ~ /^\// || $0 == ".." || $0 ~ /^\.\.\// || $0 ~ /\/\.\.\// || $0 ~ /\/\.\.$/ || $0 ~ /\\/) {
        print $0
        exit 0
      }
    }
  ')"
  if [ -n "$BAD_PATH" ]; then
    echo "install.sh: refusing archive with unsafe path entry: $BAD_PATH" >&2
    exit 1
  fi
}

validate_tarball() {
  # $1 = tarball path. Fail closed on empty archives, unsafe paths, symlinks,
  # hardlinks, FIFOs, or device nodes before extracting anything.
  TAR_PATH="$1"
  validate_tarball_paths "$TAR_PATH"
  VERBOSE="$(tar -tvzf "$TAR_PATH")" || {
    echo "install.sh: failed to inspect archive entry types for $TAR_PATH" >&2
    exit 1
  }
  BAD_TYPE="$(printf '%s\n' "$VERBOSE" | awk '
    {
      t = substr($1, 1, 1)
      if (t != "-" && t != "d") {
        print $0
        exit 0
      }
    }
  ')"
  if [ -n "$BAD_TYPE" ]; then
    echo "install.sh: refusing archive with non-regular entry: $BAD_TYPE" >&2
    exit 1
  fi
}

sh_single_quote() {
  # Print $1 as a safely escaped POSIX single-quoted literal without
  # interpreting backslashes, dollar signs, backticks, or quotes.
  PF_Q_IN="$1" awk '
    BEGIN {
      q = sprintf("%c", 39)
      s = ENVIRON["PF_Q_IN"]
      gsub(q, q "\\" q q, s)
      printf "%s%s%s", q, s, q
    }
  '
}

validate_node_tarball() {
  # $1 = Node tarball path, $2 = expected top-level stem directory.
  # Rejects unsafe paths, non-file/dir/symlink entries, symlinks at the root
  # or along bin/node ancestors, absolute/backslash symlink targets, and any
  # relative symlink escaping outside the extracted top-level stem directory.
  NODE_CHECK_TAR="$1"
  NODE_CHECK_STEM="$2"
  validate_tarball_paths "$NODE_CHECK_TAR"
  NODE_VERBOSE="$(tar -tvzf "$NODE_CHECK_TAR")" || {
    echo "install.sh: failed to inspect archive entry types for $NODE_CHECK_TAR" >&2
    exit 1
  }
  BAD_NODE_ENTRY="$(printf '%s\n' "$NODE_VERBOSE" | PF_STEM="$NODE_CHECK_STEM" awk '
    BEGIN { stem = ENVIRON["PF_STEM"] }
    {
      line = $0
      t = substr(line, 1, 1)
      if (t != "-" && t != "d" && t != "l") {
        print "non-regular entry: " line
        exit 0
      }
      if (t == "l") {
        arrow = index(line, " -> ")
        if (arrow == 0) {
          print "unparseable symlink: " line
          exit 0
        }
        target = substr(line, arrow + 4)
        left = substr(line, 1, arrow - 1)
        nleft = split(left, parts, /[ \t]+/)
        entry = parts[nleft]
        sub(/^\.\//, "", entry)
        sub(/\/$/, "", entry)
        if (entry == stem || entry == stem "/bin" || entry == stem "/bin/node") {
          print "forbidden symlink on critical path: " entry
          exit 0
        }
        if (target == "" || target ~ /^\// || target ~ /\\/) {
          print "unsafe symlink target: " entry " -> " target
          exit 0
        }
        # Track directory depth inside the archive root so relative symlinks
        # (like bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js) must stay
        # strictly inside the top-level stem directory.
        nentry = split(entry, eparts, "/")
        if (eparts[1] != stem || nentry < 2) {
          print "symlink outside package root: " entry
          exit 0
        }
        depth = nentry - 2 # directory components beneath stem
        ntarg = split(target, tparts, "/")
        for (i = 1; i <= ntarg; i++) {
          seg = tparts[i]
          if (seg == "" || seg == ".") continue
          if (seg == "..") {
            depth--
            if (depth < 0) {
              print "symlink escapes package root: " entry " -> " target
              exit 0
            }
          } else {
            depth++
          }
        }
      }
    }
  ')"
  if [ -n "$BAD_NODE_ENTRY" ]; then
    echo "install.sh: refusing Node.js archive with ${BAD_NODE_ENTRY}" >&2
    exit 1
  fi
}

validate_extracted_node_symlinks() {
  # $1 = canonical extracted root directory (no trailing slash).
  # Rejects every directory symlink, cyclic/broken symlink, or symlink whose
  # physical resolved target (including chained relative symlinks) escapes $1.
  NODE_ROOT_REAL="$1"
  SYMLINK_LIST="$(find "$NODE_ROOT_REAL" -type l)" || {
    echo "install.sh: failed to scan extracted Node.js symlinks" >&2
    exit 1
  }
  if [ -z "$SYMLINK_LIST" ]; then
    return 0
  fi
  printf '%s\n' "$SYMLINK_LIST" | while IFS= read -r LINK_PATH; do
    [ -n "$LINK_PATH" ] || continue
    if [ -d "$LINK_PATH" ]; then
      echo "install.sh: refusing directory symlink in Node.js archive: $LINK_PATH" >&2
      exit 1
    fi
    CUR="$LINK_PATH"
    HOPS=0
    while [ -L "$CUR" ]; do
      HOPS=$((HOPS + 1))
      if [ "$HOPS" -gt 16 ]; then
        echo "install.sh: refusing cyclic or excessive symlink chain in Node.js archive: $LINK_PATH" >&2
        exit 1
      fi
      TARGET="$(readlink "$CUR")" || {
        echo "install.sh: failed to read symlink: $CUR" >&2
        exit 1
      }
      case "$TARGET" in
        ""|/*|*/|*\\*)
          echo "install.sh: refusing unsafe symlink target: $CUR -> $TARGET" >&2
          exit 1
          ;;
      esac
      CUR_DIR="$(dirname -- "$CUR")"
      CUR_DIR_REAL="$(CDPATH= cd -P -- "$CUR_DIR" 2>/dev/null && pwd -P)" || {
        echo "install.sh: failed to resolve symlink parent dir: $CUR_DIR" >&2
        exit 1
      }
      case "$CUR_DIR_REAL" in
        "$NODE_ROOT_REAL"|"${NODE_ROOT_REAL}/"*) ;;
        *)
          echo "install.sh: refusing symlink resolving outside Node.js root: $LINK_PATH" >&2
          exit 1
          ;;
      esac
      NEXT_RAW="${CUR_DIR_REAL}/${TARGET}"
      NEXT_BASE="$(basename -- "$NEXT_RAW")"
      if [ "$NEXT_BASE" = "." ] || [ "$NEXT_BASE" = ".." ]; then
        echo "install.sh: refusing directory symlink target in Node.js archive: $LINK_PATH -> $TARGET" >&2
        exit 1
      fi
      NEXT_DIR="$(dirname -- "$NEXT_RAW")"
      NEXT_DIR_REAL="$(CDPATH= cd -P -- "$NEXT_DIR" 2>/dev/null && pwd -P)" || {
        echo "install.sh: refusing symlink target outside Node.js root: $LINK_PATH -> $TARGET" >&2
        exit 1
      }
      case "$NEXT_DIR_REAL" in
        "$NODE_ROOT_REAL"|"${NODE_ROOT_REAL}/"*) ;;
        *)
          echo "install.sh: refusing symlink escaping Node.js root: $LINK_PATH -> $TARGET" >&2
          exit 1
          ;;
      esac
      CUR="${NEXT_DIR_REAL}/${NEXT_BASE}"
    done
    if [ ! -e "$CUR" ] || [ -d "$CUR" ]; then
      echo "install.sh: refusing broken or directory symlink target in Node.js archive: $LINK_PATH" >&2
      exit 1
    fi
  done || exit 1
}

install_managed_node() {
  echo "Node.js >= 24 not found (detected major: ${NODE_MAJOR}). Installing Node 24 LTS into ${NODE_DIR}..."
  NODE_SHASUMS="${STAGE}/NODE_SHASUMS256.txt"
  fetch "${NODE_BASE_URL}SHASUMS256.txt" "$NODE_SHASUMS" || {
    echo "install.sh: failed to download Node.js SHASUMS256.txt from ${NODE_BASE_URL}" >&2
    exit 1
  }
  NODE_SUFFIX="-${NODE_DIST_OS}-${NODE_DIST_ARCH}.tar.gz"
  MATCHES="$(awk -v suffix="$NODE_SUFFIX" '
    {
      sub(/\r$/, "")
      if (NF < 2) next
      sum = tolower($1)
      file = $2
      sub(/^\*/, "", file)
      if (file ~ /^node-v24\.[0-9]+\.[0-9]+/ && length(file) > length(suffix) && substr(file, length(file) - length(suffix) + 1) == suffix) {
        print sum " " file
      }
    }
  ' "$NODE_SHASUMS")"
  if [ -z "$MATCHES" ]; then
    echo "install.sh: no Node 24 ${NODE_DIST_OS}-${NODE_DIST_ARCH} tarball found in SHASUMS256.txt" >&2
    exit 1
  fi
  COUNT="$(printf '%s\n' "$MATCHES" | wc -l | tr -d ' ')"
  if [ "$COUNT" != "1" ]; then
    echo "install.sh: ambiguous Node 24 entries in SHASUMS256.txt" >&2
    exit 1
  fi
  NODE_EXPECTED_SHA="$(printf '%s' "$MATCHES" | awk '{print $1}')"
  NODE_TAR_NAME="$(printf '%s' "$MATCHES" | awk '{print $2}')"
  if ! printf '%s' "$NODE_EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "install.sh: malformed Node.js SHA-256 checksum: $NODE_EXPECTED_SHA" >&2
    exit 1
  fi
  if ! printf '%s' "$NODE_TAR_NAME" | grep -Eq '^node-v24\.[0-9]+\.[0-9]+-(darwin|linux)-(arm64|x64)\.tar\.gz$'; then
    echo "install.sh: unexpected Node.js tarball filename: $NODE_TAR_NAME" >&2
    exit 1
  fi

  NODE_TAR_PATH="${STAGE}/${NODE_TAR_NAME}"
  fetch "${NODE_BASE_URL}${NODE_TAR_NAME}" "$NODE_TAR_PATH" || {
    echo "install.sh: failed to download ${NODE_TAR_NAME}" >&2
    exit 1
  }
  verify_checksum "$NODE_TAR_PATH" "$NODE_EXPECTED_SHA"
  NODE_STEM="${NODE_TAR_NAME%.tar.gz}"
  validate_node_tarball "$NODE_TAR_PATH" "$NODE_STEM"

  NODE_PARENT="$(dirname -- "$NODE_DIR")"
  mkdir -p "$NODE_PARENT"
  NODE_TMP="$(mktemp -d "${NODE_PARENT}/.pitchfork-node.XXXXXX")"
  NODE_TMP_REAL="$(CDPATH= cd -- "$NODE_TMP" && pwd -P)"
  tar -xzf "$NODE_TAR_PATH" -C "$NODE_TMP" || {
    echo "install.sh: failed to extract ${NODE_TAR_NAME}" >&2
    exit 1
  }
  NODE_EXTRACTED="${NODE_TMP}/${NODE_STEM}"
  if [ -L "$NODE_EXTRACTED" ] || [ ! -d "$NODE_EXTRACTED" ]; then
    echo "install.sh: extracted Node.js root missing or is a symlink in ${NODE_TAR_NAME}" >&2
    exit 1
  fi
  if [ -L "${NODE_EXTRACTED}/bin" ] || [ ! -d "${NODE_EXTRACTED}/bin" ]; then
    echo "install.sh: bin directory missing or is a symlink in ${NODE_TAR_NAME}" >&2
    exit 1
  fi
  if [ ! -f "${NODE_EXTRACTED}/bin/node" ] || [ -L "${NODE_EXTRACTED}/bin/node" ]; then
    echo "install.sh: bin/node missing or invalid in ${NODE_TAR_NAME}" >&2
    exit 1
  fi
  NODE_EXTRACTED_REAL="$(CDPATH= cd -- "$NODE_EXTRACTED" && pwd -P)"
  NODE_BIN_DIR_REAL="$(CDPATH= cd -- "${NODE_EXTRACTED}/bin" && pwd -P)"
  case "$NODE_EXTRACTED_REAL" in
    "${NODE_TMP_REAL}/"*) ;;
    *)
      echo "install.sh: extracted Node.js root resolved outside temp dir" >&2
      exit 1
      ;;
  esac
  case "$NODE_BIN_DIR_REAL" in
    "${NODE_EXTRACTED_REAL}/"*) ;;
    *)
      echo "install.sh: extracted Node.js bin dir resolved outside extracted root" >&2
      exit 1
      ;;
  esac
  validate_extracted_node_symlinks "$NODE_EXTRACTED_REAL"
  chmod 755 "${NODE_EXTRACTED}/bin/node"
  EXTRACTED_MAJOR="$(node_major_of "${NODE_EXTRACTED}/bin/node")"
  if [ "$EXTRACTED_MAJOR" -lt 24 ]; then
    echo "install.sh: downloaded Node.js binary reported major version ${EXTRACTED_MAJOR} (expected >= 24)" >&2
    exit 1
  fi

  NODE_BACKUP=""
  if [ -e "$NODE_DIR" ] || [ -L "$NODE_DIR" ]; then
    NODE_BAK_CAND="${NODE_DIR}.bak.$$"
    if [ -e "$NODE_BAK_CAND" ] || [ -L "$NODE_BAK_CAND" ]; then
      echo "install.sh: backup path already exists: ${NODE_BAK_CAND}" >&2
      exit 1
    fi
    NODE_BACKUP="$NODE_BAK_CAND"
    mv -- "$NODE_DIR" "$NODE_BACKUP"
  fi
  if ! mv -- "$NODE_EXTRACTED" "$NODE_DIR"; then
    if [ -n "$NODE_BACKUP" ] && { [ -e "$NODE_BACKUP" ] || [ -L "$NODE_BACKUP" ]; }; then
      if mv -- "$NODE_BACKUP" "$NODE_DIR"; then
        NODE_BACKUP=""
      else
        echo "install.sh: failed to restore previous Node.js from ${NODE_BACKUP}" >&2
      fi
    fi
    echo "install.sh: failed to move managed Node.js into ${NODE_DIR}" >&2
    exit 1
  fi
  rm -rf "$NODE_TMP"
  NODE_TMP=""

  MANAGED_NODE_BIN="${NODE_DIR}/bin/node"
  NODE_SOURCE="managed"
  NODE_MAJOR="$EXTRACTED_MAJOR"
  echo "Installed managed Node.js (major ${NODE_MAJOR}) to ${NODE_DIR}"
}

lookup_checksum() {
  # $1 = archive filename; prints validated lowercase 64-hex SHA-256.
  ARCHIVE_NAME="$1"
  MATCHES="$(awk -v name="$ARCHIVE_NAME" '
    {
      sub(/\r$/, "")
      if (NF == 0) next
      sum = $1
      file = substr($0, length($1) + 1)
      sub(/^[ \t]+/, "", file)
      sub(/^\*/, "", file)
      if (file == name) print tolower(sum)
    }
  ' "${STAGE}/SHA256SUMS.txt")"
  if [ -z "$MATCHES" ]; then
    echo "install.sh: no checksum entry for $ARCHIVE_NAME in SHA256SUMS.txt" >&2
    exit 1
  fi
  COUNT="$(printf '%s\n' "$MATCHES" | wc -l | tr -d ' ')"
  if [ "$COUNT" != "1" ]; then
    echo "install.sh: ambiguous duplicate checksum entries for $ARCHIVE_NAME in SHA256SUMS.txt" >&2
    exit 1
  fi
  EXPECTED="$MATCHES"
  if ! printf '%s' "$EXPECTED" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "install.sh: malformed SHA-256 checksum for $ARCHIVE_NAME: $EXPECTED" >&2
    exit 1
  fi
  printf '%s' "$EXPECTED"
}

resolve_latest_version() {
  EFFECTIVE=""
  if command -v curl >/dev/null 2>&1; then
    EFFECTIVE="$(curl -fsSLI -o /dev/null -w '%{url_effective}' -- "${REPO_URL}/releases/latest")" || {
      echo "install.sh: failed to resolve latest release tag" >&2
      exit 1
    }
  elif command -v wget >/dev/null 2>&1; then
    EFFECTIVE="$(wget --spider --max-redirect=5 -S "${REPO_URL}/releases/latest" 2>&1 | awk '/^[[:space:]]*[Ll]ocation:/ {loc=$2} END {sub(/\r$/, "", loc); print loc}')" || {
      echo "install.sh: failed to resolve latest release tag" >&2
      exit 1
    }
  else
    echo "install.sh: neither curl nor wget found in PATH" >&2
    exit 1
  fi
  TAG="${EFFECTIVE##*/}"
  if ! is_valid_semver_tag "$TAG"; then
    echo "install.sh: could not determine valid latest release tag from: $EFFECTIVE" >&2
    exit 1
  fi
  VERSION="$TAG"
}

if [ "$VERSION" = "latest" ]; then
  resolve_latest_version
fi
if [ -z "$BASE_URL" ]; then
  BASE_URL="${REPO_URL}/releases/download/${VERSION}/"
fi
compute_names

download_and_verify() {
  # $1 = archive name; downloads, verifies SHA-256, checks archive safety,
  # and extracts under $STAGE/extract-$1.
  ARCHIVE="$1"
  EXPECTED="$(lookup_checksum "$ARCHIVE")"
  fetch "${BASE_URL}${ARCHIVE}" "${STAGE}/${ARCHIVE}" || {
    echo "install.sh: failed to download ${ARCHIVE}" >&2
    exit 1
  }
  verify_checksum "${STAGE}/${ARCHIVE}" "$EXPECTED"
  validate_tarball "${STAGE}/${ARCHIVE}"
  EXTRACT_DIR="${STAGE}/extract-${ARCHIVE}"
  mkdir -p "$EXTRACT_DIR"
  tar -xzf "${STAGE}/${ARCHIVE}" -C "$EXTRACT_DIR" || {
    echo "install.sh: failed to extract $ARCHIVE" >&2
    exit 1
  }
}

# Fetch SHA256SUMS.txt once, then download, verify, and validate all archives
# before creating or modifying anything under PREFIX (fail closed).
fetch "${BASE_URL}SHA256SUMS.txt" "${STAGE}/SHA256SUMS.txt" || {
  echo "install.sh: failed to download SHA256SUMS.txt" >&2
  exit 1
}

download_and_verify "$CLI_ARCHIVE"
CLI_ROOT="${STAGE}/extract-${CLI_ARCHIVE}/${CLI_STEM}"
for BIN in fk fkd; do
  if [ ! -f "${CLI_ROOT}/bin/${BIN}" ]; then
    echo "install.sh: bin/${BIN} missing from $CLI_ARCHIVE" >&2
    exit 1
  fi
done
if [ ! -f "${CLI_ROOT}/lib/pitchfork/package.json" ]; then
  echo "install.sh: lib/pitchfork/package.json missing from $CLI_ARCHIVE" >&2
  exit 1
fi

HAS_RUNNER=0
if [ -f "${CLI_ROOT}/bin/fk-runner" ]; then
  HAS_RUNNER=1
fi

REX_BIN=""
if [ "$SKIP_TUI" != "1" ]; then
  download_and_verify "$REX_ARCHIVE"
  REX_BIN="${STAGE}/extract-${REX_ARCHIVE}/fk-rex"
  if [ ! -f "$REX_BIN" ]; then
    echo "install.sh: fk-rex missing from $REX_ARCHIVE" >&2
    exit 1
  fi
fi

# Optionally download and verify the Desktop bundle before committing PREFIX.
DESKTOP_STAGE=""
if [ "$INSTALL_DESKTOP" = "1" ] && [ -n "$DESKTOP_ASSET" ]; then
  DESKTOP_EXPECTED="$(lookup_checksum "$DESKTOP_ASSET")"
  DESKTOP_STAGE="${STAGE}/${DESKTOP_ASSET}"
  fetch "${BASE_URL}${DESKTOP_ASSET}" "$DESKTOP_STAGE" || {
    echo "install.sh: failed to download ${DESKTOP_ASSET}" >&2
    exit 1
  }
  verify_checksum "$DESKTOP_STAGE" "$DESKTOP_EXPECTED"
fi

# Bootstrap Node 24 LTS after verifying release artifacts (and only if needed).
if [ "$NODE_SOURCE" = "missing" ]; then
  install_managed_node
fi

# --- Transactional install inside PREFIX filesystem with full rollback ---
[ -d "$PREFIX" ] || CREATED_PREFIX=1
[ -d "${PREFIX}/bin" ] || CREATED_BIN=1
[ -d "${PREFIX}/lib" ] || CREATED_LIB=1
mkdir -p "${PREFIX}/bin" "${PREFIX}/lib"
TX_ACTIVE=1
INSTALL_TMP="$(mktemp -d "${PREFIX}/.pitchfork-install.XXXXXX")"
STAGING_DIR="${INSTALL_TMP}/stage"
BACKUP_DIR="${INSTALL_TMP}/backup"
mkdir -p "${STAGING_DIR}/bin" "${BACKUP_DIR}/bin" "${BACKUP_DIR}/lib"

inject_node_resolver() {
  # $1 = staged wrapper path
  # Rewrites standard 'exec node ...' release wrappers so they prefer system
  # Node >= 24, otherwise fall back to the managed Node 24 install.
  WRAPPER_PATH="$1"
  if ! grep -q '^exec node ' "$WRAPPER_PATH"; then
    return 0
  fi
  if grep -q 'PITCHFORK_NODE_BIN' "$WRAPPER_PATH"; then
    return 0
  fi
  TMP_WRAP="${WRAPPER_PATH}.nodewrap"
  QUOTED_NODE_DIR="$(sh_single_quote "$NODE_DIR")"
  PF_NODE_DIR_Q="$QUOTED_NODE_DIR" awk '
    BEGIN {
      q = sprintf("%c", 39)
      default_node_dir_q = ENVIRON["PF_NODE_DIR_Q"]
    }
    /^exec node / && !injected {
      print "PITCHFORK_NODE_BIN=\"\""
      print "if command -v node >/dev/null 2>&1; then"
      print "  _PF_NODE_MAJOR=\"$(node -p \"Number(process.versions.node.split(" q "." q ")[0])\" 2>/dev/null || echo 0)\""
      print "  case \"$_PF_NODE_MAJOR\" in " q q "|*[!0-9]*) _PF_NODE_MAJOR=0 ;; esac"
      print "  if [ \"$_PF_NODE_MAJOR\" -ge 24 ]; then PITCHFORK_NODE_BIN=\"node\"; fi"
      print "fi"
      print "if [ -z \"$PITCHFORK_NODE_BIN\" ]; then"
      print "  if [ -n \"${PITCHFORK_NODE_DIR:-}\" ] && [ -x \"${PITCHFORK_NODE_DIR}/bin/node\" ]; then"
      print "    PITCHFORK_NODE_BIN=\"${PITCHFORK_NODE_DIR}/bin/node\""
      print "  else"
      print "    _PF_DEFAULT_NODE_DIR=" default_node_dir_q
      print "    for _PF_CAND in \"${_PF_DEFAULT_NODE_DIR}/bin/node\" \"${XDG_DATA_HOME:-${HOME}/.local/share}/pitchfork/node/bin/node\"; do"
      print "      if [ -x \"$_PF_CAND\" ]; then PITCHFORK_NODE_BIN=\"$_PF_CAND\"; break; fi"
      print "    done"
      print "  fi"
      print "fi"
      print "if [ -z \"$PITCHFORK_NODE_BIN\" ]; then PITCHFORK_NODE_BIN=\"node\"; fi"
      sub(/^exec node /, "exec \"$PITCHFORK_NODE_BIN\" ")
      injected = 1
    }
    { print }
  ' "$WRAPPER_PATH" > "$TMP_WRAP"
  mv -f -- "$TMP_WRAP" "$WRAPPER_PATH"
  chmod 755 "$WRAPPER_PATH"
}

stage_bin() {
  # $1 = source file, $2 = destination binary name
  cp -- "$1" "${STAGING_DIR}/bin/$2"
  chmod 755 "${STAGING_DIR}/bin/$2"
}

stage_bin "${CLI_ROOT}/bin/fk" "fk"
stage_bin "${CLI_ROOT}/bin/fkd" "fkd"
inject_node_resolver "${STAGING_DIR}/bin/fk"
inject_node_resolver "${STAGING_DIR}/bin/fkd"
if [ "$HAS_RUNNER" = "1" ]; then
  stage_bin "${CLI_ROOT}/bin/fk-runner" "fk-runner"
  inject_node_resolver "${STAGING_DIR}/bin/fk-runner"
fi
if [ "$SKIP_TUI" != "1" ]; then
  stage_bin "$REX_BIN" "fk-rex"
fi
cp -R -- "${CLI_ROOT}/lib/pitchfork" "${STAGING_DIR}/pitchfork"

# Back up all existing targets before moving any new files into place.
# Rollback inspects backup paths directly on disk, so no HAD_* flag lag exists.
if [ -e "${PREFIX}/lib/pitchfork" ] || [ -L "${PREFIX}/lib/pitchfork" ]; then
  mv -- "${PREFIX}/lib/pitchfork" "${BACKUP_DIR}/lib/pitchfork"
fi
if [ -e "${PREFIX}/bin/fk" ] || [ -L "${PREFIX}/bin/fk" ]; then
  mv -- "${PREFIX}/bin/fk" "${BACKUP_DIR}/bin/fk"
fi
if [ -e "${PREFIX}/bin/fkd" ] || [ -L "${PREFIX}/bin/fkd" ]; then
  mv -- "${PREFIX}/bin/fkd" "${BACKUP_DIR}/bin/fkd"
fi
if [ "$HAS_RUNNER" = "1" ] && { [ -e "${PREFIX}/bin/fk-runner" ] || [ -L "${PREFIX}/bin/fk-runner" ]; }; then
  mv -- "${PREFIX}/bin/fk-runner" "${BACKUP_DIR}/bin/fk-runner"
fi
if [ "$SKIP_TUI" != "1" ] && { [ -e "${PREFIX}/bin/fk-rex" ] || [ -L "${PREFIX}/bin/fk-rex" ]; }; then
  mv -- "${PREFIX}/bin/fk-rex" "${BACKUP_DIR}/bin/fk-rex"
fi

# Commit all staged targets; mark MOVED_* immediately before each move so a
# signal arriving as mv exits still triggers full cleanup of that target.
# Any failure or signal triggers rollback_install() once via cleanup().
MOVED_LIB=1
mv -- "${STAGING_DIR}/pitchfork" "${PREFIX}/lib/pitchfork"
MOVED_FK=1
mv -f -- "${STAGING_DIR}/bin/fk" "${PREFIX}/bin/fk"
MOVED_FKD=1
mv -f -- "${STAGING_DIR}/bin/fkd" "${PREFIX}/bin/fkd"
if [ "$HAS_RUNNER" = "1" ]; then
  MOVED_RUNNER=1
  mv -f -- "${STAGING_DIR}/bin/fk-runner" "${PREFIX}/bin/fk-runner"
fi
if [ "$SKIP_TUI" != "1" ]; then
  MOVED_REX=1
  mv -f -- "${STAGING_DIR}/bin/fk-rex" "${PREFIX}/bin/fk-rex"
fi

# Only discard backups after every single move succeeded.
TX_COMMITTED=1
rm -rf "$INSTALL_TMP"
INSTALL_TMP=""

if [ "$INSTALL_DESKTOP" = "1" ]; then
  if [ -n "$DESKTOP_STAGE" ]; then
    DESKTOP_DIR="$(dirname -- "$DESKTOP_DEST")"
    mkdir -p "$DESKTOP_DIR"
    DESKTOP_TMP="$(mktemp "${DESKTOP_DIR}/.pitchfork-desktop.XXXXXX")"
    cp -- "$DESKTOP_STAGE" "$DESKTOP_TMP"
    if [ "$OS" = "linux" ]; then
      chmod 755 "$DESKTOP_TMP"
    else
      chmod 644 "$DESKTOP_TMP"
    fi
    mv -f -- "$DESKTOP_TMP" "$DESKTOP_DEST"
    DESKTOP_TMP=""
    echo "Downloaded Pitchfork Desktop to ${DESKTOP_DEST}"
    if [ "$OS" = "darwin" ]; then
      echo "Open it and drag Pitchfork.app into Applications: open \"${DESKTOP_DEST}\""
    else
      echo "Launch it with: ${DESKTOP_DEST} (if FUSE is unavailable, add --appimage-extract-and-run)"
    fi
  else
    echo "install.sh: Desktop bundles are published for macOS arm64 and Linux x86_64 only (skipped on ${OS}/${ARCH})." >&2
  fi
fi

echo "Installed Pitchfork ${VERSION} to ${PREFIX}"
case ":${PATH}:" in
  *:"${PREFIX}/bin":*) ;;
  *) echo "Add ${PREFIX}/bin to your PATH." ;;
esac

if [ "$NO_SETUP" != "1" ]; then
  SETUP_OUT="${STAGE}/setup.out"
  if "${PREFIX}/bin/fk" setup --auto > "$SETUP_OUT"; then
    cat "$SETUP_OUT"
    if grep -q "No supported coding harnesses found" "$SETUP_OUT"; then
      echo ""
      echo "Install a coding harness to get started:"
      echo "  Claude Code:  curl -fsSL https://claude.ai/install.sh | bash"
      echo "  Codex:        npm install -g @openai/codex"
      echo "  OpenCode:     curl -fsSL https://opencode.ai/v2/install | bash"
      echo "Then re-run: fk setup"
    fi
  else
    cat "$SETUP_OUT"
    echo "install.sh: warning: automatic harness setup did not complete; run 'fk setup' manually." >&2
  fi
fi

if [ "$SHOULD_START" = "1" ]; then
  echo ""
  echo "Starting Pitchfork daemon..."
  if ! "${PREFIX}/bin/fk" daemon start; then
    echo "install.sh: failed to start fkd; inspect logs with 'fk daemon logs' or run 'fk daemon start' manually." >&2
    exit 1
  fi
  if ! "${PREFIX}/bin/fk" daemon status; then
    echo "install.sh: fkd started but 'fk daemon status' did not succeed; inspect logs with 'fk daemon logs'." >&2
    exit 1
  fi
fi

echo "Next steps:"
echo "  fk --demo   # try a demo workspace"
if [ "$NO_SETUP" != "1" ]; then
  echo "  fk setup    # re-run harness auto-detection"
else
  echo "  fk setup    # configure providers"
fi
if [ "$SHOULD_START" != "1" ]; then
  echo "  fk daemon start && fk daemon status"
fi
if [ "$INSTALL_DESKTOP" != "1" ]; then
  if [ "$OS" = "darwin" ] && [ "$ARCH" = "arm64" ]; then
    echo "  Desktop app: ${REPO_URL}/releases/download/${VERSION}/Pitchfork-${VERSION}.dmg"
  elif [ "$OS" = "linux" ] && [ "$ARCH" = "x86_64" ]; then
    echo "  Desktop app: ${REPO_URL}/releases/download/${VERSION}/Pitchfork-${VERSION}-linux-x86_64.AppImage"
  fi
fi

# Only discard the previous managed Node.js backup once the entire install succeeded.
if [ -n "${NODE_BACKUP:-}" ]; then
  rm -rf -- "$NODE_BACKUP"
  NODE_BACKUP=""
fi