#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
node --input-type=module >"$tmp/test.js" <<'JS'
import {stripTypeScriptTypes} from "node:module";
import {readFileSync} from "node:fs";
console.log(stripTypeScriptTypes(readFileSync("web/src/telemetry.ts","utf8")).replace(/^export /gm,""));
console.log("(()=>{");
console.log(stripTypeScriptTypes(readFileSync("web/src/roster-release.ts","utf8")).replace(/^import .*$/gm,"").replace(/^export /gm,""));
console.log("Object.assign(window,{releaseOpened,installRelease});})();");
JS
swiftc -warnings-as-errors -swift-version 5 macos/Sources/{MauWebView,Telemetry}.swift test/roster-release-native.swift -o "$tmp/check"
"$tmp/check" "$tmp/test.js"
"$tmp/check" "$tmp/test.js" --off
