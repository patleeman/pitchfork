#!/usr/bin/env bash
# Deterministic iPhone Duo Simulator visual QA capture harness for Pitchfork Mobile.
#
# Runs locally on macOS, or remotely from Linux via `fk host sync` + `fk host exec`
# (zero hardcoded hostnames, IPs, bundle IDs, or team IDs).
#
# Usage:
#   apps/mobile/scripts/visual-qa.sh --out /tmp/pf-mobile-qa
#   apps/mobile/scripts/visual-qa.sh --host <fk-host> --out /tmp/pf-mobile-qa
#   apps/mobile/scripts/visual-qa.sh --host <fk-host> --simulator "Pitchfork QA Duo" --skip-test
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MOBILE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

FK_BIN="${FK_BIN:-fk}"
REMOTE_HOST="${MOBILE_QA_HOST:-}"
REMOTE_DIR="${MOBILE_QA_REMOTE_DIR:-}"
SIM_NAME="${MOBILE_QA_SIMULATOR:-Pitchfork QA Duo}"
WIDE_SIM_NAME="${MOBILE_QA_WIDE_SIMULATOR:-Pitchfork QA Wide}"
WIDE_FALLBACK=1
CLEANUP_REMOTE=0
OUT_DIR=""
SKIP_TEST=0
SKIP_BUILD=0
BUNDLE_ID="${BUNDLE_ID:-com.example.pitchfork}"
POSTURES="folded,book"
THEMES="dark,light"

usage() {
  cat <<'EOF'
Usage: visual-qa.sh [options]

Options:
  --host <fk-host>        Remote macOS fk-runner host (auto-runs locally on Darwin)
  --remote-dir <dir>      Optional staging dir matching /tmp/pitchfork-mobile-qa* (default: mktemp -d)
  --simulator <name|udid> Simulator name or UDID (default: Pitchfork QA Duo)
  --wide-simulator <name> Wide fallback simulator for 2-pane book renders (default: Pitchfork QA Wide)
  --no-wide-fallback      Do not create/use an iPad fallback when Duo is physically folded
  --bundle-id <id>        App bundle ID (default: com.example.pitchfork)
  --out <dir>             Local output dir for PNGs and manifest.json (required or auto-tmp)
  --postures <csv>        Postures to capture (default: folded,book)
  --themes <csv>          Themes to capture (default: dark,light)
  --skip-test             Skip xcodebuild test
  --skip-build            Reuse existing DerivedData build
  --cleanup               Remove remote staging dir after fetching captures
  --fk <bin>              Path to fk CLI binary (default: fk)
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) REMOTE_HOST="$2"; shift 2 ;;
    --remote-dir) REMOTE_DIR="$2"; shift 2 ;;
    --simulator) SIM_NAME="$2"; shift 2 ;;
    --wide-simulator) WIDE_SIM_NAME="$2"; shift 2 ;;
    --no-wide-fallback) WIDE_FALLBACK=0; shift ;;
    --bundle-id) BUNDLE_ID="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --postures) POSTURES="$2"; shift 2 ;;
    --themes) THEMES="$2"; shift 2 ;;
    --skip-test) SKIP_TEST=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --cleanup) CLEANUP_REMOTE=1; shift ;;
    --fk) FK_BIN="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$(mktemp -d /tmp/pitchfork-mobile-qa.XXXXXX)"
fi
mkdir -p "$OUT_DIR"

SAFE_TOKEN_RE='^[A-Za-z0-9._-]+$'
SAFE_REMOTE_DIR_RE='^/tmp/pitchfork-mobile-qa[A-Za-z0-9._-]*$'

validate_token() {
  local label="$1"
  local value="$2"
  if [[ -z "$value" || "$value" == *".."* || ! "$value" =~ $SAFE_TOKEN_RE ]]; then
    echo "Error: invalid $label '$value' (allowed: [A-Za-z0-9._-], no '..')." >&2
    exit 2
  fi
}

validate_remote_dir() {
  local dir="$1"
  if [[ ! "$dir" =~ $SAFE_REMOTE_DIR_RE || "$dir" == *".."* ]]; then
    echo "Error: unsafe --remote-dir '$dir' (must match $SAFE_REMOTE_DIR_RE without '..')." >&2
    exit 2
  fi
}

IFS=',' read -r -a _check_postures <<< "$POSTURES"
for _p in "${_check_postures[@]}"; do
  validate_token "posture" "$_p"
done
IFS=',' read -r -a _check_themes <<< "$THEMES"
for _t in "${_check_themes[@]}"; do
  validate_token "theme" "$_t"
done
validate_token "bundle-id" "$BUNDLE_ID"

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    shasum -a 256 "$file" | awk '{print $1}'
  fi
}

# Remote delegation mode (Linux -> macOS via fk host sync/exec)
if [[ "$(uname -s)" != "Darwin" ]]; then
  if [[ -z "$REMOTE_HOST" ]]; then
    echo "Error: running on non-macOS requires --host <fk-host> (see 'fk host list')." >&2
    exit 2
  fi

  RUN_NONCE="$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
  if [[ -z "$RUN_NONCE" ]]; then
    echo "Error: failed to generate per-run ownership nonce." >&2
    exit 1
  fi
  MARKER_NAME=".pitchfork-mobile-qa-owner-${RUN_NONCE}"

  if [[ -z "$REMOTE_DIR" ]]; then
    REMOTE_DIR="$("$FK_BIN" host exec "$REMOTE_HOST" "mktemp -d /tmp/pitchfork-mobile-qa.XXXXXX" | tr -d '\r\n')"
    validate_remote_dir "$REMOTE_DIR"
    # Stamp per-run ownership marker inside the freshly created mktemp directory.
    "$FK_BIN" host exec "$REMOTE_HOST" "set -e; test -d $(printf '%q' "$REMOTE_DIR") && test ! -L $(printf '%q' "$REMOTE_DIR"); printf '%s\n' $(printf '%q' "$RUN_NONCE") > $(printf '%q' "$REMOTE_DIR/$MARKER_NAME")"
  else
    validate_remote_dir "$REMOTE_DIR"
    # Refuse any pre-existing file, directory, or symlink; create exclusively via atomic mkdir (no -p).
    "$FK_BIN" host exec "$REMOTE_HOST" "set -e; target=$(printf '%q' "$REMOTE_DIR"); if [ -e \"\$target\" ] || [ -L \"\$target\" ]; then echo 'Refusing pre-existing or symlink --remote-dir' >&2; exit 2; fi; mkdir \"\$target\"; printf '%s\n' $(printf '%q' "$RUN_NONCE") > \"\$target\"/$(printf '%q' "$MARKER_NAME")"
  fi

  echo "[mobile-qa] Syncing $MOBILE_DIR -> $REMOTE_HOST:$REMOTE_DIR..."
  "$FK_BIN" host sync "$REMOTE_HOST" "$MOBILE_DIR" "$REMOTE_DIR" \
    --exclude ".git" \
    --exclude "build" \
    --exclude "DerivedData*" \
    --exclude "*.xcodeproj" \
    --exclude "Local.xcconfig"

  # Re-verify ownership marker survived sync cleanly.
  "$FK_BIN" host exec "$REMOTE_HOST" "test ! -L $(printf '%q' "$REMOTE_DIR") && test -f $(printf '%q' "$REMOTE_DIR/$MARKER_NAME") && [ \"\$(cat $(printf '%q' "$REMOTE_DIR/$MARKER_NAME"))\" = $(printf '%q' "$RUN_NONCE") ]"

  REMOTE_OUT="$REMOTE_DIR/qa-out"
  REMOTE_ARGS="--simulator $(printf '%q' "$SIM_NAME") --wide-simulator $(printf '%q' "$WIDE_SIM_NAME") --bundle-id $(printf '%q' "$BUNDLE_ID") --out $(printf '%q' "$REMOTE_OUT") --postures $(printf '%q' "$POSTURES") --themes $(printf '%q' "$THEMES")"
  [[ "$WIDE_FALLBACK" -eq 0 ]] && REMOTE_ARGS="$REMOTE_ARGS --no-wide-fallback"
  [[ "$SKIP_TEST" -eq 1 ]] && REMOTE_ARGS="$REMOTE_ARGS --skip-test"
  [[ "$SKIP_BUILD" -eq 1 ]] && REMOTE_ARGS="$REMOTE_ARGS --skip-build"

  echo "[mobile-qa] Running capture harness on $REMOTE_HOST..."
  "$FK_BIN" host exec "$REMOTE_HOST" "chmod +x $(printf '%q' "$REMOTE_DIR/scripts/visual-qa.sh") && $(printf '%q' "$REMOTE_DIR/scripts/visual-qa.sh") $REMOTE_ARGS"

  echo "[mobile-qa] Fetching captured PNGs and manifest.json with byte-size & SHA-256 verification..."
  # Transfer each file in 192 KiB raw chunks (<=256 KiB base64) so fk host exec's 512 KiB stream cap never truncates.
  FILE_LIST="$("$FK_BIN" host exec "$REMOTE_HOST" "ls -1 $(printf '%q' "$REMOTE_OUT")" | tr -d '\r')"
  TRANSFER_FAILURES=0
  TRANSFERRED_COUNT=0
  MANIFEST_VERIFIED=0
  PNG_VERIFIED_COUNT=0
  VERIFIED_PNGS=""
  while IFS= read -r fname; do
    [[ -z "$fname" ]] && continue
    if [[ "$fname" == *".."* || ! "$fname" =~ $SAFE_TOKEN_RE ]]; then
      echo "Error: refusing unsafe remote filename '$fname'." >&2
      TRANSFER_FAILURES=$((TRANSFER_FAILURES + 1))
      continue
    fi
    remote_file="$REMOTE_OUT/$fname"
    local_file="$OUT_DIR/$fname"
    # Verify remote path is a regular file (never a symlink) and capture exact size + SHA-256.
    meta="$("$FK_BIN" host exec "$REMOTE_HOST" "set -e; test ! -L $(printf '%q' "$remote_file") && test -f $(printf '%q' "$remote_file"); s=\$(wc -c < $(printf '%q' "$remote_file") | tr -d ' '); h=\$(shasum -a 256 $(printf '%q' "$remote_file") | awk '{print \$1}'); printf '%s %s\n' \"\$s\" \"\$h\"" | tr -d '\r')"
    size="$(printf '%s' "$meta" | awk '{print $1}')"
    remote_sha="$(printf '%s' "$meta" | awk '{print $2}')"
    if [[ ! "$size" =~ ^[0-9]+$ || "$size" -le 0 || ! "$remote_sha" =~ ^[0-9a-f]{64}$ ]]; then
      echo "Error: invalid metadata for remote file '$fname' (meta='$meta')." >&2
      TRANSFER_FAILURES=$((TRANSFER_FAILURES + 1))
      continue
    fi
    : > "$local_file"
    chunk_bytes=196608
    offset=0
    while (( offset < size )); do
      "$FK_BIN" host exec "$REMOTE_HOST" "dd if=$(printf '%q' "$remote_file") bs=$chunk_bytes skip=$((offset / chunk_bytes)) count=1 2>/dev/null | base64" \
        | tr -d '\r\n' \
        | base64 -d >> "$local_file"
      offset=$((offset + chunk_bytes))
    done
    local_size="$(wc -c < "$local_file" | tr -d ' ')"
    local_sha="$(compute_sha256 "$local_file")"
    if [[ "$local_size" != "$size" || "$local_sha" != "$remote_sha" ]]; then
      echo "Error: integrity mismatch for $fname (bytes $local_size/$size, sha $local_sha/$remote_sha)." >&2
      TRANSFER_FAILURES=$((TRANSFER_FAILURES + 1))
      continue
    fi
    TRANSFERRED_COUNT=$((TRANSFERRED_COUNT + 1))
    if [[ "$fname" == "manifest.json" ]]; then
      MANIFEST_VERIFIED=1
    elif [[ "$fname" == *.png ]]; then
      if ! python3 -c 'import sys; b=open(sys.argv[1],"rb").read(8); sys.exit(0 if b==b"\x89PNG\r\n\x1a\n" else 1)' "$local_file"; then
        echo "Error: invalid PNG magic header for $fname; skipping remote cleanup." >&2
        TRANSFER_FAILURES=$((TRANSFER_FAILURES + 1))
        continue
      fi
      PNG_VERIFIED_COUNT=$((PNG_VERIFIED_COUNT + 1))
      VERIFIED_PNGS="${VERIFIED_PNGS:-}${VERIFIED_PNGS:+$'\n'}${fname}"
    fi
    echo "[mobile-qa] Fetched $fname (${local_size}/${size} bytes, sha256:${local_sha:0:12} ok)"
  done <<< "$FILE_LIST"

  if (( TRANSFER_FAILURES > 0 || MANIFEST_VERIFIED != 1 || PNG_VERIFIED_COUNT < 1 )); then
    echo "Error: transfer verification failed (errors=$TRANSFER_FAILURES, manifest=$MANIFEST_VERIFIED, pngs=$PNG_VERIFIED_COUNT); skipping remote cleanup." >&2
    exit 1
  fi

  if ! python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
verified = set(x for x in sys.argv[2].splitlines() if x)
caps = d.get("captures") or []
ok = d.get("overallOk") is True and d.get("totalCaptures", 0) >= 1 and len(caps) >= 1
for c in caps:
    fn = c.get("file") if isinstance(c, dict) else None
    if not isinstance(fn, str) or fn not in verified:
        ok = False
        break
sys.exit(0 if ok else 1)
' "$OUT_DIR/manifest.json" "${VERIFIED_PNGS:-}"; then
    echo "Error: fetched manifest.json is invalid, reports overallOk != true, or references unverified PNGs; skipping remote cleanup." >&2
    exit 1
  fi

  if [[ "$CLEANUP_REMOTE" -eq 1 ]]; then
    echo "[mobile-qa] Cleaning up run-owned remote staging dir $REMOTE_DIR..."
    "$FK_BIN" host exec "$REMOTE_HOST" "set -e; target=$(printf '%q' "$REMOTE_DIR"); marker=$(printf '%q' "$REMOTE_DIR/$MARKER_NAME"); if [ -L \"\$target\" ] || [ ! -f \"\$marker\" ] || [ \"\$(cat \"\$marker\")\" != $(printf '%q' "$RUN_NONCE") ]; then echo 'Refusing cleanup: ownership marker missing or mismatched' >&2; exit 2; fi; rm -rf \"\$target\"" >/dev/null
  fi

  echo "[mobile-qa] Captures saved to: $OUT_DIR"
  ls -lh "$OUT_DIR"
  exit 0
fi

# ── Local macOS execution ────────────────────────────────────────────────────

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
cd "$MOBILE_DIR"

resolve_or_create_simulator() {
  local target="$1"
  local existing=""
  # Match by exact UDID
  if [[ "$target" =~ ^[0-9A-Fa-f-]{36}$ ]]; then
    echo "$target"
    return 0
  fi
  # Match by exact simulator name
  existing="$(xcrun simctl list devices | awk -v name="$target" '
    $0 ~ "^[[:space:]]*" name " \\([0-9A-Fa-f-]{36}\\)" {
      match($0, /[0-9A-Fa-f-]{36}/)
      print substr($0, RSTART, RLENGTH)
      exit
    }
  ')"
  if [[ -n "$existing" ]]; then
    echo "$existing"
    return 0
  fi
  # Pick iPhone Duo device type and newest available iOS runtime.
  local dtype="com.apple.CoreSimulator.SimDeviceType.iPhone-Duo"
  local runtime
  runtime="$(xcrun simctl list runtimes | awk '/^iOS / { print $NF }' | tail -n 1)"
  if [[ -z "$runtime" ]]; then
    echo "Error: no available iOS simulator runtime found." >&2
    exit 1
  fi
  echo "[mobile-qa] Creating simulator '$target' ($dtype, $runtime)..." >&2
  xcrun simctl create "$target" "$dtype" "$runtime"
}

UDID="$(resolve_or_create_simulator "$SIM_NAME")"
echo "[mobile-qa] Target simulator: $SIM_NAME ($UDID)"

# Ensure simulator is booted and ready.
state="$(xcrun simctl list devices | awk -v id="$UDID" '$0 ~ id { print $NF }')"
if [[ "$state" != "(Booted)" ]]; then
  xcrun simctl boot "$UDID" || true
fi
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || sleep 4

DERIVED="$MOBILE_DIR/DerivedData-qa"
echo "[mobile-qa] Generating Xcode project..."
xcodegen generate --quiet

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  if [[ "$SKIP_TEST" -eq 0 ]]; then
    echo "[mobile-qa] Running xcodebuild test..."
    xcodebuild test \
      -project PitchforkMobile.xcodeproj \
      -scheme PitchforkMobile \
      -destination "platform=iOS Simulator,id=$UDID" \
      -derivedDataPath "$DERIVED" \
      CODE_SIGNING_ALLOWED=NO \
      PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID"
  else
    echo "[mobile-qa] Running xcodebuild build..."
    xcodebuild build \
      -project PitchforkMobile.xcodeproj \
      -scheme PitchforkMobile \
      -destination "platform=iOS Simulator,id=$UDID" \
      -derivedDataPath "$DERIVED" \
      CODE_SIGNING_ALLOWED=NO \
      PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID"
  fi
fi

APP_PATH="$DERIVED/Build/Products/Debug-iphonesimulator/PitchforkMobile.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: built app not found at $APP_PATH" >&2
  exit 1
fi

echo "[mobile-qa] Installing $APP_PATH..."
xcrun simctl install "$UDID" "$APP_PATH"

IFS=',' read -r -a POSTURE_LIST <<< "$POSTURES"
IFS=',' read -r -a THEME_LIST <<< "$THEMES"

# Resolve or create a wide iPad simulator (>=900pt wide) for genuine 2-pane book renders
# when the iPhone Duo simulator's physical hinge is folded.
resolve_or_create_wide_simulator() {
  local target="$1"
  local existing=""
  if [[ "$target" =~ ^[0-9A-Fa-f-]{36}$ ]]; then
    echo "$target"
    return 0
  fi
  existing="$(xcrun simctl list devices | awk -v name="$target" '
    $0 ~ "^[[:space:]]*" name " \\([0-9A-Fa-f-]{36}\\)" {
      match($0, /[0-9A-Fa-f-]{36}/)
      print substr($0, RSTART, RLENGTH)
      exit
    }
  ')"
  if [[ -n "$existing" ]]; then
    echo "$existing"
    return 0
  fi
  local dtypes
  dtypes="$(xcrun simctl list devicetypes | awk '/iPad (Pro|Air) 13-inch/ { match($0, /com\.apple\.CoreSimulator\.SimDeviceType\.[^)]+/); if (RSTART > 0) print substr($0, RSTART, RLENGTH) }')"
  if [[ -z "$dtypes" ]]; then
    dtypes="$(xcrun simctl list devicetypes | awk '/iPad / { match($0, /com\.apple\.CoreSimulator\.SimDeviceType\.[^)]+/); if (RSTART > 0) print substr($0, RSTART, RLENGTH) }')"
  fi
  local runtimes
  runtimes="$(xcrun simctl list runtimes | awk '/^iOS / { print $NF }' | tail -r 2>/dev/null || xcrun simctl list runtimes | awk '/^iOS / { print $NF }' | sed '1!G;h;$!d')"
  local dtype runtime created
  for runtime in $runtimes; do
    for dtype in $dtypes; do
      if created="$(xcrun simctl create "$target" "$dtype" "$runtime" 2>/dev/null)"; then
        echo "[mobile-qa] Created wide fallback simulator '$target' ($dtype, $runtime)" >&2
        echo "$created"
        return 0
      fi
    done
  done
  existing="$(xcrun simctl list devices available | awk '/iPad (Pro|Air) 13/ { match($0, /[0-9A-Fa-f-]{36}/); if (RSTART > 0) { print substr($0, RSTART, RLENGTH); exit } }')"
  if [[ -n "$existing" ]]; then
    echo "[mobile-qa] Reusing available wide iPad simulator ($existing)" >&2
    echo "$existing"
    return 0
  fi
  echo "Error: no compatible iPad simulator found for wide 2-pane fallback." >&2
  exit 1
}

boot_and_install() {
  local target_udid="$1"
  local st
  st="$(xcrun simctl list devices | awk -v id="$target_udid" '$0 ~ id { print $NF }')"
  if [[ "$st" != "(Booted)" ]]; then
    xcrun simctl boot "$target_udid" || true
  fi
  xcrun simctl bootstatus "$target_udid" -b >/dev/null 2>&1 || sleep 4
  xcrun simctl install "$target_udid" "$APP_PATH"
}

# Detect the active rendered display on multi-display simulators (e.g. iPhone Duo) and its pixel width.
detect_active_display() {
  local target_udid="$1"
  local probe
  probe="$(xcrun simctl io "$target_udid" screenshot --type=png /dev/null 2>&1 || true)"
  local ids
  ids="$(printf '%s\n' "$probe" | awk '/--display=[0-9]+/ { match($0, /--display=([0-9]+)/); print substr($0, RSTART + 10, RLENGTH - 10) }')"
  ACTIVE_DISPLAY=""
  ACTIVE_WIDTH=0
  if [[ -z "$ids" ]]; then
    local tmp_probe
    tmp_probe="$(mktemp -t pf-disp-probe.XXXXXX.png)"
    if xcrun simctl io "$target_udid" screenshot --type=png "$tmp_probe" >/dev/null 2>&1; then
      ACTIVE_WIDTH="$(sips -g pixelWidth "$tmp_probe" 2>/dev/null | awk '/pixelWidth/{print $2}')"
    fi
    rm -f "$tmp_probe"
    echo "[mobile-qa] Selected single display (${ACTIVE_WIDTH:-0}px wide)"
    return 0
  fi
  local best_id=""
  local best_bytes=0
  local best_width=0
  local tmp_probe
  tmp_probe="$(mktemp -t pf-disp-probe.XXXXXX.png)"
  for disp in $ids; do
    xcrun simctl io "$target_udid" screenshot --display="$disp" --type=png "$tmp_probe" >/dev/null 2>&1 || continue
    local b w
    b="$(wc -c < "$tmp_probe" | tr -d ' ')"
    w="$(sips -g pixelWidth "$tmp_probe" 2>/dev/null | awk '/pixelWidth/{print $2}')"
    if (( b > best_bytes )); then
      best_bytes="$b"
      best_id="$disp"
      best_width="${w:-0}"
    fi
  done
  rm -f "$tmp_probe"
  ACTIVE_DISPLAY="$best_id"
  ACTIVE_WIDTH="$best_width"
  echo "[mobile-qa] Selected active display: --display=${ACTIVE_DISPLAY:-default} (${best_bytes} bytes, ${ACTIVE_WIDTH}px wide)"
}

# Launch once before probing so the app wakes the active display.
xcrun simctl launch "$UDID" "$BUNDLE_ID" -qaStress -qaPosture folded -qaTheme dark -qaTab main >/dev/null 2>&1 || true
sleep 1.2
detect_active_display "$UDID"

# Prepare wide fallback simulator when book/flat is requested on a physically folded Duo display.
WIDE_UDID=""
WIDE_ACTIVE_DISPLAY=""
if [[ "$WIDE_FALLBACK" -eq 1 && "$POSTURES" =~ (book|flat) && "$ACTIVE_WIDTH" -lt 1800 ]]; then
  echo "[mobile-qa] Active Duo display is folded (${ACTIVE_WIDTH}px wide); preparing wide fallback simulator '$WIDE_SIM_NAME' for genuine 2-pane book renders..."
  WIDE_UDID="$(resolve_or_create_wide_simulator "$WIDE_SIM_NAME")"
  boot_and_install "$WIDE_UDID"
  xcrun simctl launch "$WIDE_UDID" "$BUNDLE_ID" -qaStress -qaPosture book -qaTheme dark -qaTab main >/dev/null 2>&1 || true
  sleep 1.5
  saved_disp="$ACTIVE_DISPLAY"
  detect_active_display "$WIDE_UDID"
  WIDE_ACTIVE_DISPLAY="$ACTIVE_DISPLAY"
  ACTIVE_DISPLAY="$saved_disp"
fi

CAPTURES_JSON="["
FIRST=1
COUNT=0
FAILED_COUNT=0

capture_one() {
  local target_udid="$1"
  local target_display="$2"
  local posture="$3"
  local theme="$4"
  local view="$5"
  shift 5
  local extra_args=("$@")

  validate_token "posture" "$posture"
  validate_token "theme" "$theme"
  validate_token "view" "$view"

  local file_name="mobile-stress-${posture}-${theme}-${view}.png"
  local file_path="$OUT_DIR/$file_name"
  local display_args=()
  [[ -n "$target_display" ]] && display_args=(--display="$target_display")

  xcrun simctl ui "$target_udid" appearance "$theme" >/dev/null 2>&1 || true
  xcrun simctl terminate "$target_udid" "$BUNDLE_ID" >/dev/null 2>&1 || true
  sleep 0.4
  local launch_ok=true
  if ! xcrun simctl launch "$target_udid" "$BUNDLE_ID" \
    -qaStress \
    -qaPosture "$posture" \
    -qaTheme "$theme" \
    "${extra_args[@]}" >/dev/null; then
    launch_ok=false
  fi
  sleep 2.4
  local shot_ok=true
  if ! xcrun simctl io "$target_udid" screenshot "${display_args[@]}" --type=png "$file_path" >/dev/null 2>&1; then
    shot_ok=false
  fi

  local bytes=0
  local dims="unknown"
  local sha=""
  if [[ -f "$file_path" ]]; then
    bytes="$(wc -c < "$file_path" | tr -d ' ')"
    dims="$(sips -g pixelWidth -g pixelHeight "$file_path" 2>/dev/null | awk '/pixelWidth/{w=$2}/pixelHeight/{h=$2}END{if(w&&h) printf "%sx%s", w, h}')"
    sha="$(compute_sha256 "$file_path")"
  fi
  local cap_ok=false
  if [[ "$launch_ok" == true && "$shot_ok" == true && "$bytes" -gt 5000 ]]; then
    cap_ok=true
  else
    FAILED_COUNT=$((FAILED_COUNT + 1))
  fi
  echo "[mobile-qa] $([[ "$cap_ok" == true ]] && echo PASS || echo FAIL) $file_name (${dims:-unknown}, ${bytes} bytes)"

  if [[ "$FIRST" -eq 0 ]]; then CAPTURES_JSON="$CAPTURES_JSON,"; fi
  FIRST=0
  COUNT=$((COUNT + 1))
  CAPTURES_JSON="$CAPTURES_JSON{\"file\":\"$file_name\",\"posture\":\"$posture\",\"theme\":\"$theme\",\"view\":\"$view\",\"simulatorUdid\":\"$target_udid\",\"dimensions\":\"${dims:-unknown}\",\"bytes\":$bytes,\"sha256\":\"${sha:-}\",\"ok\":$cap_ok}"
}

for posture in "${POSTURE_LIST[@]}"; do
  for theme in "${THEME_LIST[@]}"; do
    case "$posture" in
      folded)
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "main" -qaTab main
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "attachments" -qaTab main -qaJumpSeq 3114
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "ledger" -qaTab ledger
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "projects" -qaTab main -qaProjects
        ;;
      book|flat)
        use_udid="${WIDE_UDID:-$UDID}"
        use_disp="${WIDE_ACTIVE_DISPLAY:-$ACTIVE_DISPLAY}"
        [[ -z "$WIDE_UDID" ]] && use_disp="$ACTIVE_DISPLAY"
        capture_one "$use_udid" "$use_disp" "$posture" "$theme" "main" -qaTab main
        capture_one "$use_udid" "$use_disp" "$posture" "$theme" "attachments" -qaTab main -qaJumpSeq 3114
        capture_one "$use_udid" "$use_disp" "$posture" "$theme" "ledger" -qaTab ledger
        ;;
      vertical)
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "main" -qaTab main
        ;;
      *)
        capture_one "$UDID" "$ACTIVE_DISPLAY" "$posture" "$theme" "main" -qaTab main
        ;;
    esac
  done
done

CAPTURES_JSON="$CAPTURES_JSON]"
OVERALL_OK=false
if (( COUNT > 0 && FAILED_COUNT == 0 )); then
  OVERALL_OK=true
fi
cat > "$OUT_DIR/manifest.json" <<MANIFEST
{
  "schemaVersion": 1,
  "platform": "mobile",
  "mode": "stress",
  "simulator": "$SIM_NAME",
  "simulatorUdid": "$UDID",
  "bundleId": "$BUNDLE_ID",
  "capturedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "totalCaptures": $COUNT,
  "failedCaptures": $FAILED_COUNT,
  "overallOk": $OVERALL_OK,
  "captures": $CAPTURES_JSON
}
MANIFEST

echo "[mobile-qa] Wrote manifest: $OUT_DIR/manifest.json ($COUNT captures, failed=$FAILED_COUNT, overallOk=$OVERALL_OK)"
if [[ "$OVERALL_OK" != true ]]; then
  exit 1
fi
