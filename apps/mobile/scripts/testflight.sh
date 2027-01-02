#!/usr/bin/env bash
# Archives Pitchfork Mobile (iOS) and optionally uploads it to TestFlight.
#
# Usage:
#   apps/mobile/scripts/testflight.sh                      archive, sign, and upload
#   apps/mobile/scripts/testflight.sh --archive-only       signed archive, no upload
#   apps/mobile/scripts/testflight.sh --dry-run            unsigned Release archive only
#   apps/mobile/scripts/testflight.sh --distribute         upload, wait for VALID, attach to external group
#
# Distribution options (used with --distribute):
#   --external-group <name>   Target beta group name (default: Public Beta)
#   --ensure-group            Create the external group with public link enabled if missing
#   --submit-review           Submit the uploaded build for Beta App Review
#   --timeout-minutes <N>     Minutes to wait for App Store Connect processing (default: 45)
#
# Configuration (priority: env vars -> TESTFLIGHT_ENV file -> Local.xcconfig):
#   TEAM_ID / DEVELOPMENT_TEAM         Apple Developer Team ID
#   BUNDLE_ID / PRODUCT_BUNDLE_IDENTIFIER  App bundle ID (default: com.example.pitchfork)
#   ASC_APP_ID                         Optional App Store Connect app ID for --distribute
#   ASC_KEY_ID                         App Store Connect API key ID (optional for upload)
#   ASC_ISSUER_ID                      App Store Connect issuer ID (optional for upload)
#   ASC_KEY_PATH                       Path to AuthKey_*.p8 file (optional for upload)
#   TESTFLIGHT_ENV                     Optional dotenv file exporting the vars above
#   BUILD_NUMBER                       Optional CURRENT_PROJECT_VERSION override
#   MARKETING_VERSION                  Optional MARKETING_VERSION override
set -euo pipefail

cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"

dry_run=false
archive_only=false
distribute=false
external_group=""
ensure_group=false
submit_review=false
timeout_minutes=""

usage() {
  echo "usage: $0 [--dry-run | --archive-only] [--distribute] [--external-group <name>] [--ensure-group] [--submit-review] [--timeout-minutes <N>]" >&2
}

require_value() {
  local flag="$1"
  local val="${2:-}"
  if [[ -z "$val" || "$val" == -* ]]; then
    echo "error: option $flag requires a non-flag value." >&2
    usage
    exit 2
  fi
}

while (($# > 0)); do
  case "$1" in
    --dry-run) dry_run=true ;;
    --archive-only) archive_only=true ;;
    --distribute) distribute=true ;;
    --external-group)
      if (($# < 2)); then
        echo "error: option --external-group requires a value." >&2
        usage
        exit 2
      fi
      require_value "--external-group" "$2"
      external_group="$2"
      shift
      ;;
    --ensure-group) ensure_group=true ;;
    --submit-review) submit_review=true ;;
    --timeout-minutes)
      if (($# < 2)); then
        echo "error: option --timeout-minutes requires a value." >&2
        usage
        exit 2
      fi
      require_value "--timeout-minutes" "$2"
      if ! [[ "$2" =~ ^[1-9][0-9]{0,2}$ ]] || ((10#$2 < 1 || 10#$2 > 120)); then
        echo "error: --timeout-minutes must be an integer between 1 and 120." >&2
        exit 2
      fi
      timeout_minutes="$2"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
  shift
done

# Safe, non-executing KEY=VALUE dotenv parser (no eval or source).
load_testflight_env() {
  local env_file="$1"
  local raw_line line key val ch out i

  # Record caller-provided overrides so env vars keep priority over the file.
  local orig_team="${TEAM_ID:-${DEVELOPMENT_TEAM:-}}"
  local orig_bundle="${BUNDLE_ID:-${PRODUCT_BUNDLE_IDENTIFIER:-}}"
  local orig_key_id="${ASC_KEY_ID:-}"
  local orig_issuer_id="${ASC_ISSUER_ID:-}"
  local orig_key_path="${ASC_KEY_PATH:-}"
  local orig_app_id="${ASC_APP_ID:-}"
  local orig_group="${ASC_EXTERNAL_GROUP:-${TESTFLIGHT_GROUP:-}}"
  local orig_build="${BUILD_NUMBER:-}"
  local orig_marketing="${MARKETING_VERSION:-}"

  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    raw_line="${raw_line%$'\r'}"
    # Trim leading whitespace
    line="${raw_line#"${raw_line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    if ! [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]]; then
      continue
    fi
    key="${BASH_REMATCH[1]}"
    val="${BASH_REMATCH[2]}"

    # Parse value without executing shell syntax.
    if [[ "$val" == \'* ]]; then
      val="${val#\'}"
      out=""
      for ((i = 0; i < ${#val}; i++)); do
        ch="${val:i:1}"
        [[ "$ch" == "'" ]] && break
        out+="$ch"
      done
      val="$out"
    elif [[ "$val" == \"* ]]; then
      val="${val#\"}"
      out=""
      for ((i = 0; i < ${#val}; i++)); do
        ch="${val:i:1}"
        if [[ "$ch" == "\\" ]] && ((i + 1 < ${#val})); then
          local next_ch="${val:i+1:1}"
          if [[ "$next_ch" == '"' || "$next_ch" == "\\" ]]; then
            out+="$next_ch"
            i=$((i + 1))
            continue
          fi
        fi
        [[ "$ch" == '"' ]] && break
        out+="$ch"
      done
      val="$out"
    else
      # Strip unquoted inline comments and trim trailing whitespace.
      val="${val%%#*}"
      val="${val%"${val##*[![:space:]]}"}"
    fi

    # Allowlist only expected TestFlight configuration keys.
    case "$key" in
      TEAM_ID|DEVELOPMENT_TEAM)
        if [[ -z "$orig_team" ]]; then export "$key=$val"; fi
        ;;
      BUNDLE_ID|PRODUCT_BUNDLE_IDENTIFIER)
        if [[ -z "$orig_bundle" ]]; then export "$key=$val"; fi
        ;;
      ASC_KEY_ID)
        if [[ -z "$orig_key_id" ]]; then export ASC_KEY_ID="$val"; fi
        ;;
      ASC_ISSUER_ID)
        if [[ -z "$orig_issuer_id" ]]; then export ASC_ISSUER_ID="$val"; fi
        ;;
      ASC_KEY_PATH)
        if [[ -z "$orig_key_path" ]]; then export ASC_KEY_PATH="$val"; fi
        ;;
      ASC_APP_ID)
        if [[ -z "$orig_app_id" ]]; then export ASC_APP_ID="$val"; fi
        ;;
      ASC_EXTERNAL_GROUP|TESTFLIGHT_GROUP)
        if [[ -z "$orig_group" ]]; then export "$key=$val"; fi
        ;;
      BUILD_NUMBER)
        if [[ -z "$orig_build" ]]; then export BUILD_NUMBER="$val"; fi
        ;;
      MARKETING_VERSION)
        if [[ -z "$orig_marketing" ]]; then export MARKETING_VERSION="$val"; fi
        ;;
      APPLE_*|TESTFLIGHT_*)
        if [[ -z "${!key:-}" ]]; then
          export "$key=$val"
        fi
        ;;
      *)
        # Ignore unrelated/unexpected keys instead of polluting the environment.
        ;;
    esac
  done <"$env_file"
  return 0
}

# Load optional external env file before checking vars (never hardcoded).
if [[ -n "${TESTFLIGHT_ENV:-}" ]]; then
  if [[ ! -f "$TESTFLIGHT_ENV" ]]; then
    echo "TESTFLIGHT_ENV file not found: $TESTFLIGHT_ENV" >&2
    exit 1
  fi
  load_testflight_env "$TESTFLIGHT_ENV"
fi

# Read a simple KEY = VALUE entry from Local.xcconfig when present.
read_xcconfig() {
  local key="$1"
  [[ -f Local.xcconfig ]] || return 0
  awk -F'=' -v k="$key" '
    $1 ~ "^[[:space:]]*" k "[[:space:]]*$" {
      val=$2
      sub(/^[[:space:]]+/, "", val)
      sub(/[[:space:]]+$/, "", val)
      print val
      exit
    }
  ' Local.xcconfig
}

team_id="${TEAM_ID:-${DEVELOPMENT_TEAM:-$(read_xcconfig DEVELOPMENT_TEAM)}}"
bundle_id="${BUNDLE_ID:-${PRODUCT_BUNDLE_IDENTIFIER:-$(read_xcconfig PRODUCT_BUNDLE_IDENTIFIER)}}"
bundle_id="${bundle_id:-com.example.pitchfork}"

build_number="${BUILD_NUMBER:-$(date -u +%Y%m%d.%H%M)}"
marketing_version="${MARKETING_VERSION:-}"
out="build/testflight"
archive="$out/PitchforkMobile-$build_number.xcarchive"
log="$out/xcodebuild-$build_number.log"

if ! $dry_run && [[ -z "$team_id" ]]; then
  echo "DEVELOPMENT_TEAM / TEAM_ID is required for signed archives or uploads." >&2
  echo "Set TEAM_ID=... or configure DEVELOPMENT_TEAM in apps/mobile/Local.xcconfig." >&2
  exit 1
fi

if ! $dry_run && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i -w $$ &
fi

mkdir -p "$out"
xcodegen generate --quiet

auth=()
if [[ -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" && -n "${ASC_KEY_PATH:-}" ]]; then
  expanded_key_path="${ASC_KEY_PATH/#\~/$HOME}"
  if [[ ! -f "$expanded_key_path" ]]; then
    echo "ASC_KEY_PATH file not found: $expanded_key_path" >&2
    exit 1
  fi
  auth=(
    -authenticationKeyPath "$expanded_key_path"
    -authenticationKeyID "$ASC_KEY_ID"
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"
  )
fi

if ! $dry_run && command -v security >/dev/null 2>&1; then
  if ! security show-keychain-info login.keychain-db >/dev/null 2>&1; then
    echo "The login keychain is locked: unlock the Mac once and run again." >&2
    exit 1
  fi
fi

signing=()
if $dry_run; then
  signing=(CODE_SIGNING_ALLOWED=NO)
else
  signing=(-allowProvisioningUpdates)
  if ((${#auth[@]} > 0)); then
    signing+=("${auth[@]}")
  fi
fi

build_settings=(
  CURRENT_PROJECT_VERSION="$build_number"
  PRODUCT_BUNDLE_IDENTIFIER="$bundle_id"
)
if [[ -n "$team_id" ]]; then
  build_settings+=(DEVELOPMENT_TEAM="$team_id")
fi
if [[ -n "$marketing_version" ]]; then
  build_settings+=(MARKETING_VERSION="$marketing_version")
fi

echo "Archiving PitchforkMobile build $build_number (bundle: $bundle_id, log: $log)…"
if ! xcodebuild archive \
  -project PitchforkMobile.xcodeproj \
  -scheme PitchforkMobile \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$archive" \
  "${signing[@]}" \
  "${build_settings[@]}" >"$log" 2>&1; then
  grep -E "error:" "$log" | sort -u | head -20 >&2 || true
  echo "Archive failed; see $log." >&2
  exit 1
fi

if $dry_run || $archive_only; then
  echo "Archive at $archive. Nothing was uploaded."
  exit 0
fi

options="$out/ExportOptions.plist"
cat >"$options" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>${team_id}</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST

export_args=(
  -exportArchive
  -archivePath "$archive"
  -exportOptionsPlist "$options"
  -exportPath "$out/export-$build_number"
  -allowProvisioningUpdates
)
if ((${#auth[@]} > 0)); then
  export_args+=("${auth[@]}")
fi

echo "Uploading PitchforkMobile build $build_number to App Store Connect…"
if ! xcodebuild "${export_args[@]}" >>"$log" 2>&1; then
  grep -E "error:" "$log" | sort -u | head -20 >&2 || true
  echo "Upload failed; see $log." >&2
  exit 1
fi

echo "Uploaded PitchforkMobile build $build_number to TestFlight."

if $distribute; then
  if ! command -v node >/dev/null 2>&1; then
    echo "node is required for --distribute." >&2
    exit 1
  fi
  dist_args=(--build "$build_number" --bundle-id "$bundle_id")
  if [[ -n "$marketing_version" ]]; then
    dist_args+=(--version "$marketing_version")
  fi
  if [[ -n "$external_group" ]]; then
    dist_args+=(--group "$external_group")
  fi
  if $ensure_group; then
    dist_args+=(--ensure-group)
  fi
  if $submit_review; then
    dist_args+=(--submit-review)
  fi
  if [[ -n "$timeout_minutes" ]]; then
    dist_args+=(--timeout-minutes "$timeout_minutes")
  fi
  node scripts/testflight-distribute.mjs "${dist_args[@]}"
fi
