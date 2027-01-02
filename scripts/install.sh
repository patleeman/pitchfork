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
BASE_URL="${PITCHFORK_RELEASE_BASE_URL:-}"
REPO="${PITCHFORK_REPO:-patleeman/pitchfork}"
STAGE=""
INSTALL_TMP=""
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

NL="$(printf '\nx')"
NL="${NL%x}"

usage() {
  cat <<'EOF'
Usage: sh install.sh [--version VERSION] [--prefix DIR] [--dry-run] [--skip-tui] [--no-setup]
  --version VERSION   Release tag to install (default: latest)
  --prefix DIR        Install root (default: $HOME/.local)
  --dry-run           Print the install plan and exit without downloading
  --skip-tui          Install only the fk/fkd CLI, skip the fk-rex TUI
  --no-setup          Skip automatic 'fk setup --auto' harness detection
  --help              Show this help
Environment:
  PITCHFORK_REPO              GitHub repository slug (default: patleeman/pitchfork)
  PITCHFORK_RELEASE_BASE_URL  Override the download base URL (file:// or
                              http(s)://). Requires an explicit --version.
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
if [ "$OS" = "linux" ] && [ "$ARCH" = "arm64" ]; then
  echo "install.sh: no Linux arm64 release artifact is published yet" >&2
  exit 1
fi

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

if [ "$OS" = "darwin" ]; then
  if [ "$ARCH" = "arm64" ]; then
    REX_TARGET="aarch64-apple-darwin"
  else
    REX_TARGET="x86_64-apple-darwin"
  fi
else
  REX_TARGET="x86_64-unknown-linux-gnu"
fi

compute_names() {
  CLI_STEM="pitchfork-cli-${OS}-${ARCH}-${VERSION}"
  CLI_ARCHIVE="${CLI_STEM}.tar.gz"
  REX_ARCHIVE="fk-rex-${REX_TARGET}-${VERSION}.tar.gz"
}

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
  echo "  CLI:        ${BASE_URL}${CLI_ARCHIVE}"
  if [ "$SKIP_TUI" != "1" ]; then
    echo "  TUI:        ${BASE_URL}${REX_ARCHIVE}"
  else
    echo "  TUI:        skipped (--skip-tui)"
  fi
  echo "  Prefix:     ${PREFIX}"
  if [ "$NO_SETUP" != "1" ]; then
    echo "  Setup:      ${PREFIX}/bin/fk setup --auto (detect installed harnesses)"
  else
    echo "  Setup:      skipped (--no-setup)"
  fi
  echo "  Checksums:  ${BASE_URL}SHA256SUMS.txt (verified before install)"
  echo "  Next steps: fk --demo / fk setup"
  exit 0
fi

# --- Preflight required tools ---
for TOOL in node tar awk grep sed tr; do
  if ! command -v "$TOOL" >/dev/null 2>&1; then
    echo "install.sh: required tool not found in PATH: $TOOL" >&2
    exit 1
  fi
done
NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) NODE_MAJOR=0 ;;
esac
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "install.sh: node >= 24 is required (found major version: ${NODE_MAJOR})" >&2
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

validate_tarball() {
  # $1 = tarball path. Fail closed on empty archives, absolute paths,
  # parent traversal segments, backslashes, symlinks, hardlinks, FIFOs,
  # or device nodes before extracting anything.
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

stage_bin() {
  # $1 = source file, $2 = destination binary name
  cp -- "$1" "${STAGING_DIR}/bin/$2"
  chmod 755 "${STAGING_DIR}/bin/$2"
}

stage_bin "${CLI_ROOT}/bin/fk" "fk"
stage_bin "${CLI_ROOT}/bin/fkd" "fkd"
if [ "$HAS_RUNNER" = "1" ]; then
  stage_bin "${CLI_ROOT}/bin/fk-runner" "fk-runner"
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

echo "Installed Pitchfork ${VERSION} to ${PREFIX}"
case ":${PATH}:" in
  *:"${PREFIX}/bin":*) ;;
  *) echo "Add ${PREFIX}/bin to your PATH." ;;
esac
if [ "$NO_SETUP" != "1" ]; then
  if ! "${PREFIX}/bin/fk" setup --auto; then
    echo "install.sh: warning: automatic harness setup did not complete; run 'fk setup' manually." >&2
  fi
fi
echo "Next steps:"
echo "  fk --demo   # try a demo workspace"
if [ "$NO_SETUP" != "1" ]; then
  echo "  fk setup    # re-run harness auto-detection"
else
  echo "  fk setup    # configure providers"
fi
