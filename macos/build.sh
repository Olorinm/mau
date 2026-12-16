#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Mau macOS desktop app can only be built on macOS." >&2
  exit 1
fi

MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$MACOS_DIR/.." && pwd)"
BUILD_DIR="$MACOS_DIR/build"


INSTALL_PATH=""
DEFAULT_URL="${MAU_DESKTOP_URL:-http://127.0.0.1:8790}"
DEFAULT_DIR="${MAU_DESKTOP_DIR:-}"
LAUNCH_AGENT_LABEL="${MAU_LAUNCH_AGENT_LABEL:-com.local.mau-native}"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --install)
      INSTALL_PATH="${2:?Missing path for --install}"
      shift 2
      ;;
    --no-install)
      INSTALL_PATH=""
      shift
      ;;
    --url)
      DEFAULT_URL="${2:?Missing value for --url}"
      shift 2
      ;;
    --dir)
      DEFAULT_DIR="${2:?Missing value for --dir}"
      shift 2
      ;;
    --label)
      LAUNCH_AGENT_LABEL="${2:?Missing value for --label}"
      shift 2
      ;;
    *)
      INSTALL_PATH="$1"
      shift
      ;;
  esac
done

mkdir -p "$BUILD_DIR"
STAGING="$(mktemp -d "$BUILD_DIR/.build.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
APP_BUNDLE="$STAGING/Mau.app"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"

ICONSET="$STAGING/AppIcon.iconset"
swift "$MACOS_DIR/scripts/gen-icon.swift" "$ICONSET"
iconutil -c icns "$ICONSET" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns"

# A portable archive must not inherit the build machine's deployment target.
target=()
if [[ "${MAU_PORTABLE_BUILD:-}" == 1 ]]; then
  target=(-target arm64-apple-macosx13.0)
fi
swiftc ${target[@]+"${target[@]}"} \
  -O \
  -swift-version 5 \
  -framework AppKit \
  -framework WebKit \
  -o "$APP_BUNDLE/Contents/MacOS/Mau" \
  "$MACOS_DIR"/Sources/*.swift

PLIST="$APP_BUNDLE/Contents/Info.plist"
cp "$MACOS_DIR/Info.plist" "$PLIST"

# Stamp version and local checkout defaults into Info.plist (no hardcoded user paths in source).
VERSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$REPO_ROOT/package.json" 2>/dev/null || echo "0.1.0")"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$PLIST" >/dev/null
if [[ "${MAU_PORTABLE_BUILD:-}" != 1 && "${MAU_INCLUDE_REPO_ROOT:-}" == 1 ]]; then
  /usr/libexec/PlistBuddy -c "Add :MauRepoRoot string $REPO_ROOT" "$PLIST" >/dev/null
fi
/usr/libexec/PlistBuddy -c "Add :MauDefaultURL string $DEFAULT_URL" "$PLIST" >/dev/null
/usr/libexec/PlistBuddy -c "Add :MauLaunchAgentLabel string $LAUNCH_AGENT_LABEL" "$PLIST" >/dev/null
if [[ -n "$DEFAULT_DIR" ]]; then
  /usr/libexec/PlistBuddy -c "Add :MauDefaultDir string $DEFAULT_DIR" "$PLIST" >/dev/null
fi

codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1

# The CLI and standalone build share the same bundle identity check.
install_bundle() {
  (cd "$REPO_ROOT" && node --input-type=module -e '
    import { installMauBundle } from "./src/cli/macos-bundle.ts";
    installMauBundle(process.argv[1], process.argv[2]);' "$APP_BUNDLE" "$1")
}
install_bundle "$BUILD_DIR/Mau.app"
if [[ -n "$INSTALL_PATH" ]]; then
  # Resolve relative install destinations against the caller's working directory.
  [[ "$INSTALL_PATH" = /* ]] || INSTALL_PATH="$PWD/$INSTALL_PATH"
  install_bundle "$INSTALL_PATH"
  echo "$INSTALL_PATH"
else
  echo "$BUILD_DIR/Mau.app"
fi
