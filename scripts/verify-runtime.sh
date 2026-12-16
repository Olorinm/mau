#!/bin/sh
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export MAU_ARCHIVE_DIR="${MAU_ARCHIVE_DIR:-$PWD/.packages}" MAU_CONFIG_DIR="$work/config" MAU_BIN_DIR="$work/bin" MAU_INSTALL_DIR="$work/mau"
export MAU_APP_DIR="$work/Applications"
export PATH="$MAU_BIN_DIR:/usr/bin:/bin"
sh scripts/install.sh
if [ "$(uname -s)" = Darwin ]; then
  app="$MAU_APP_DIR/Mau.app"
  test -x "$MAU_INSTALL_DIR/current/macos/Mau.app/Contents/MacOS/Mau"
  test -x "$app/Contents/MacOS/Mau"
  codesign --verify --deep --strict "$app"
  plist="$app/Contents/Info.plist"
  test "$(plutil -extract CFBundleIdentifier raw "$plist")" = com.local.mau.desktop
  if plutil -p "$plist" | grep -E 'MauDefaultDir|MauRepoRoot|/Users/'; then exit 1; fi
fi
cd "$work"
mkdir -p config
printf '%s\n' '{"url":"https://remote.example","owner":"test"}' >config/session.json
cp config/session.json before
trap 'mau stop >/dev/null || true; rm -rf "$work"' EXIT
export MAU_TARGET=native
mau doctor
mau up --temporary --wait --no-open --port "${MAU_TEST_PORT:-18790}" >ready
cmp before config/session.json
mau up --temporary --wait --no-open --port "${MAU_TEST_PORT:-18790}" >again
cmp ready again
if grep -Fqf config/native/token ready again config/native/service.log; then exit 1; fi
mau doctor | grep '"running":true' >/dev/null
mau team init --template starter --dry-run | grep '"template":"starter"' >/dev/null
mau status | grep '"healthy":true'
mau config set updates.auto false | grep '"updates.auto":false' >/dev/null
mau config set ui.fontSize large >/dev/null
mau config get ui.fontSize | grep '"value":"large"'
mau stop
mau status | grep '"running":false'
trap - EXIT
rm -rf "$work"
