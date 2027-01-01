#!/usr/bin/env bash
set -euo pipefail

# Generic macOS build/deploy helper using `fk host sync` and `fk host exec --script`.
# Zero HTTP servers, zero stray ports, zero machine-specific paths or hostnames.

FK_BIN="${FK_BIN:-fk}"
HOST="${DEPLOY_HOST:-}"
TARGET="${DEPLOY_TARGET:-desktop}"
LOCAL_DIR="${DEPLOY_LOCAL_DIR:-.}"
REMOTE_DIR="${DEPLOY_REMOTE_DIR:-}"
BUILD_CMD="${DEPLOY_BUILD_CMD:-}"
SKIP_SYNC=0
SKIP_BUILD=0
EXCLUDES=(
  ".git"
  "node_modules"
  "dist"
  "target"
  "build"
  "*.xcodeproj"
)
CUSTOM_EXCLUDES=()

usage() {
  cat <<'EOF'
Usage: deploy-mac.sh --host <host> --remote-dir <dir> [options]

Options:
  --host <host>          Connected remote fk-runner host (or DEPLOY_HOST)
  --target <desktop|ios> Deployment target (default: desktop, or DEPLOY_TARGET)
  --local-dir <dir>      Local source directory to sync (default: ., or DEPLOY_LOCAL_DIR)
  --remote-dir <dir>     Destination directory on the remote host (or DEPLOY_REMOTE_DIR)
  --exclude <pattern>    Extra tar --exclude pattern (repeatable)
  --no-default-excludes  Do not apply default excludes (.git, node_modules, dist, target, build, *.xcodeproj)
  --build-cmd <cmd>      Override remote build command (or DEPLOY_BUILD_CMD)
  --skip-sync            Skip directory sync and only execute the remote build step
  --skip-build           Sync files without running the remote build step
  --fk <bin>             Path to fk CLI binary (default: fk, or FK_BIN)
  -h, --help             Show this help message
EOF
}

require_arg() {
  if [[ $# -lt 2 || -z "${2:-}" ]]; then
    echo "Error: $1 requires a value." >&2
    usage >&2
    exit 2
  fi
}

USE_DEFAULTS=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) require_arg "$@"; HOST="$2"; shift 2 ;;
    --target) require_arg "$@"; TARGET="$2"; shift 2 ;;
    --local-dir) require_arg "$@"; LOCAL_DIR="$2"; shift 2 ;;
    --remote-dir) require_arg "$@"; REMOTE_DIR="$2"; shift 2 ;;
    --exclude) require_arg "$@"; CUSTOM_EXCLUDES+=("$2"); shift 2 ;;
    --no-default-excludes) USE_DEFAULTS=0; shift ;;
    --build-cmd) require_arg "$@"; BUILD_CMD="$2"; shift 2 ;;
    --skip-sync) SKIP_SYNC=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --fk) require_arg "$@"; FK_BIN="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$HOST" || -z "$REMOTE_DIR" ]]; then
  echo "Error: --host and --remote-dir are required." >&2
  usage >&2
  exit 2
fi

if [[ "$TARGET" != "desktop" && "$TARGET" != "ios" ]]; then
  echo "Error: --target must be 'desktop' or 'ios' (got '$TARGET')." >&2
  exit 2
fi

if [[ ! -d "$LOCAL_DIR" ]]; then
  echo "Error: local directory does not exist: $LOCAL_DIR" >&2
  exit 2
fi

SYNC_ARGS=("host" "sync" "$HOST" "$LOCAL_DIR" "$REMOTE_DIR")
if [[ "$USE_DEFAULTS" -eq 1 ]]; then
  for pat in "${EXCLUDES[@]}"; do
    SYNC_ARGS+=("--exclude" "$pat")
  done
fi
for pat in "${CUSTOM_EXCLUDES[@]}"; do
  if [[ -n "$pat" ]]; then
    SYNC_ARGS+=("--exclude" "$pat")
  fi
done

if [[ "$SKIP_SYNC" -eq 0 ]]; then
  echo "==> Syncing ${LOCAL_DIR} -> ${HOST}:${REMOTE_DIR}"
  "$FK_BIN" "${SYNC_ARGS[@]}"
fi

if [[ "$SKIP_BUILD" -eq 1 ]]; then
  echo "==> Skipping remote build (--skip-build)"
  exit 0
fi

if [[ -z "$BUILD_CMD" ]]; then
  if [[ "$TARGET" == "desktop" ]]; then
    BUILD_CMD='if [ -f package.json ]; then pnpm install --frozen-lockfile && pnpm tauri build; else echo "No package.json found in remote dir" >&2; exit 1; fi'
  else
    BUILD_CMD='if command -v xcodegen >/dev/null 2>&1 && [ -f project.yml ]; then xcodegen generate; fi; xcodebuild -list'
  fi
fi

echo "==> Running remote ${TARGET} build on ${HOST}:${REMOTE_DIR}"
{
  cat <<'EOF'
set -euo pipefail
echo "Remote host: $(uname -sm)"
echo "Working dir: $(pwd)"
EOF
  printf '%s\n' "$BUILD_CMD"
} | "$FK_BIN" host exec "$HOST" --cwd "$REMOTE_DIR" --script -
