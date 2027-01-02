#!/usr/bin/env bash
# Build, code-sign (hardened runtime), notarize, and staple Pitchfork.app DMG
# on a local macOS machine using an installed Developer ID Application cert.
#
# Supports either:
#   1) App Store Connect API Key (recommended):
#        APPLE_API_KEY       (Key ID, e.g. <APPLE_API_KEY_ID>)
#        APPLE_API_ISSUER    (Issuer UUID)
#        APPLE_API_KEY_PATH  (path to AuthKey_<KEY_ID>.p8)
#   2) Apple ID + app-specific password:
#        APPLE_ID
#        APPLE_PASSWORD
#        APPLE_TEAM_ID
#
# Optional:
#   APPLE_SIGNING_IDENTITY  ("Developer ID Application: ... (TEAMID)")
#                           Auto-detected from Keychain if omitted and unique.
#   SKIP_NOTARIZE=1         Sign only (skip notarization and stapling).
#   OUTPUT_DMG=PATH         Copy final DMG to PATH.
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "sign-macos-release.sh: must be run on macOS" >&2
  exit 1
fi

SKIP_NOTARIZE="${SKIP_NOTARIZE:-0}"
OUTPUT_DMG="${OUTPUT_DMG:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-notarize)
      SKIP_NOTARIZE=1
      shift
      ;;
    --output)
      if [ $# -lt 2 ]; then
        echo "sign-macos-release.sh: --output requires a path" >&2
        exit 2
      fi
      OUTPUT_DMG="$2"
      shift 2
      ;;
    --help|-h)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "sign-macos-release.sh: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(dirname -- "$SCRIPT_DIR")"

for TOOL in pnpm security xcrun spctl codesign; do
  if ! command -v "$TOOL" >/dev/null 2>&1; then
    echo "sign-macos-release.sh: required tool not found in PATH: $TOOL" >&2
    exit 1
  fi
done

if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  if ! SECURITY_OUT="$(security find-identity -v -p codesigning 2>&1)"; then
    echo "sign-macos-release.sh: security find-identity failed:" >&2
    printf '%s\n' "$SECURITY_OUT" >&2
    exit 1
  fi
  IDENTITIES="$(printf '%s\n' "$SECURITY_OUT" | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p')"
  COUNT="$(printf '%s\n' "$IDENTITIES" | awk 'NF { c++ } END { print c+0 }')"
  if [ "$COUNT" -eq 0 ]; then
    echo "sign-macos-release.sh: no 'Developer ID Application' certificate found in Keychain." >&2
    echo "Install your Developer ID cert or set APPLE_SIGNING_IDENTITY explicitly." >&2
    exit 1
  elif [ "$COUNT" -gt 1 ]; then
    echo "sign-macos-release.sh: multiple Developer ID certificates found; set APPLE_SIGNING_IDENTITY:" >&2
    printf '%s\n' "$IDENTITIES" >&2
    exit 1
  fi
  APPLE_SIGNING_IDENTITY="$(printf '%s\n' "$IDENTITIES" | awk 'NF { print; exit }')"
fi
export APPLE_SIGNING_IDENTITY
echo "Signing identity: ${APPLE_SIGNING_IDENTITY}"

AUTH_MODE="none"
if [ "$SKIP_NOTARIZE" = "1" ]; then
  AUTH_MODE="skip"
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
elif [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ] && [ -n "${APPLE_API_KEY_PATH:-}" ]; then
  if [ ! -f "$APPLE_API_KEY_PATH" ]; then
    echo "sign-macos-release.sh: APPLE_API_KEY_PATH does not exist: ${APPLE_API_KEY_PATH}" >&2
    exit 1
  fi
  AUTH_MODE="api-key"
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  AUTH_MODE="apple-id"
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
else
  echo "sign-macos-release.sh: missing notarization credentials." >&2
  echo "Set APPLE_API_KEY + APPLE_API_ISSUER + APPLE_API_KEY_PATH, or APPLE_ID + APPLE_PASSWORD + APPLE_TEAM_ID," >&2
  echo "or pass --skip-notarize to produce a signed (non-notarized) DMG." >&2
  exit 1
fi
echo "Notarization mode: ${AUTH_MODE}"

cd "$REPO_ROOT"
pnpm --dir apps/desktop exec tauri build --bundles app,dmg

APP_PATH="$(find apps/desktop/src-tauri/target/release/bundle/macos -maxdepth 2 -name '*.app' -print -quit)"
DMG_PATH="$(find apps/desktop/src-tauri/target/release/bundle/dmg -maxdepth 2 -name '*.dmg' -print -quit)"

if [ -z "$APP_PATH" ] || [ -z "$DMG_PATH" ]; then
  echo "sign-macos-release.sh: expected .app and .dmg artifacts were not produced" >&2
  exit 1
fi

echo "Verifying code signature on ${APP_PATH}..."
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [ "$AUTH_MODE" = "api-key" ] || [ "$AUTH_MODE" = "apple-id" ]; then
  if xcrun stapler validate "$DMG_PATH" >/dev/null 2>&1; then
    echo "DMG already has a valid stapled notarization ticket."
  else
    echo "Notarizing and stapling ${DMG_PATH}..."
    if [ "$AUTH_MODE" = "api-key" ]; then
      xcrun notarytool submit "$DMG_PATH" \
        --key "$APPLE_API_KEY_PATH" \
        --key-id "$APPLE_API_KEY" \
        --issuer "$APPLE_API_ISSUER" \
        --wait
    else
      xcrun notarytool submit "$DMG_PATH" \
        --apple-id "$APPLE_ID" \
        --password "$APPLE_PASSWORD" \
        --team-id "$APPLE_TEAM_ID" \
        --wait
    fi
    xcrun stapler staple "$DMG_PATH"
    xcrun stapler validate "$DMG_PATH"
  fi
  echo "Verifying Gatekeeper assessment on ${DMG_PATH}..."
  spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG_PATH"
fi

if [ -n "$OUTPUT_DMG" ]; then
  mkdir -p "$(dirname -- "$OUTPUT_DMG")"
  cp -- "$DMG_PATH" "$OUTPUT_DMG"
  echo "Wrote signed DMG to ${OUTPUT_DMG}"
else
  echo "Signed DMG ready at ${DMG_PATH}"
fi
