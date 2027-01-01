#!/usr/bin/env bash
# Archives Pitchfork Mobile (iOS) and optionally uploads it to TestFlight.
#
# Usage:
#   apps/mobile/scripts/testflight.sh                 archive, sign, and upload
#   apps/mobile/scripts/testflight.sh --archive-only  signed archive, no upload
#   apps/mobile/scripts/testflight.sh --dry-run       unsigned Release archive only
#
# Configuration (priority: env vars -> TESTFLIGHT_ENV file -> Local.xcconfig):
#   TEAM_ID / DEVELOPMENT_TEAM         Apple Developer Team ID
#   BUNDLE_ID / PRODUCT_BUNDLE_IDENTIFIER  App bundle ID (default: com.example.pitchfork)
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
case "${1:-}" in
  --dry-run) dry_run=true ;;
  --archive-only) archive_only=true ;;
  "") ;;
  *) echo "usage: $0 [--dry-run | --archive-only]" >&2; exit 2 ;;
esac

# Load optional external env file before checking vars (never hardcoded).
if [[ -n "${TESTFLIGHT_ENV:-}" ]]; then
  if [[ ! -f "$TESTFLIGHT_ENV" ]]; then
    echo "TESTFLIGHT_ENV file not found: $TESTFLIGHT_ENV" >&2
    exit 1
  fi
  # Preserve caller-provided env overrides by recording them first.
  orig_team="${TEAM_ID:-${DEVELOPMENT_TEAM:-}}"
  orig_bundle="${BUNDLE_ID:-${PRODUCT_BUNDLE_IDENTIFIER:-}}"
  orig_key_id="${ASC_KEY_ID:-}"
  orig_issuer_id="${ASC_ISSUER_ID:-}"
  orig_key_path="${ASC_KEY_PATH:-}"
  # shellcheck disable=SC1090
  source "$TESTFLIGHT_ENV"
  [[ -n "$orig_team" ]] && DEVELOPMENT_TEAM="$orig_team"
  [[ -n "$orig_bundle" ]] && PRODUCT_BUNDLE_IDENTIFIER="$orig_bundle"
  [[ -n "$orig_key_id" ]] && ASC_KEY_ID="$orig_key_id"
  [[ -n "$orig_issuer_id" ]] && ASC_ISSUER_ID="$orig_issuer_id"
  [[ -n "$orig_key_path" ]] && ASC_KEY_PATH="$orig_key_path"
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
