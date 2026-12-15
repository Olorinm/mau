#!/bin/sh
# Install an immutable, verified runtime. No package manager or privileged writes.
set -eu
umask 077
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  *) echo 'Unsupported platform. Use the source installation.' >&2; exit 1 ;;
esac
prefix=${MAU_INSTALL_DIR:-"$HOME/.local/share/mau"}
bin=${MAU_BIN_DIR:-"$HOME/.local/bin"}
mkdir -p "$prefix/releases" "$bin"
if [ -e "$bin/mau" ] && ! grep -q '^# mau-runtime-launcher$' "$bin/mau"; then
  echo "Refusing to replace an unrelated command at $bin/mau. Choose another MAU_BIN_DIR." >&2
  exit 1
fi
stage=$(mktemp -d "$prefix/.install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
file=mau-$platform.tar.gz
if [ -n "${MAU_ARCHIVE_DIR:-}" ]; then
  cp "$MAU_ARCHIVE_DIR/$file" "$MAU_ARCHIVE_DIR/$file.sha256" "$stage/"
else
  url=https://github.com/Olorinm/mau/releases/latest/download
  if [ -n "${MAU_VERSION:-}" ]; then url="https://github.com/Olorinm/mau/releases/download/$MAU_VERSION"; fi
  for asset in "$file" "$file.sha256"; do
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url/$asset" -o "$stage/$asset"
  done
fi
expected=$(awk 'NR==1 {print $1}' "$stage/$file.sha256")
if command -v sha256sum >/dev/null; then digest=$(sha256sum "$stage/$file"); else digest=$(shasum -a 256 "$stage/$file"); fi
[ "${digest%% *}" = "$expected" ] || { echo "Mau checksum mismatch" >&2; exit 1; }
dest="$prefix/releases/$expected"
if [ ! -d "$dest" ]; then
  mkdir "$stage/runtime"
  tar -xzf "$stage/$file" -C "$stage/runtime"
  "$stage/runtime/bin/mau" --version >/dev/null
  mv "$stage/runtime" "$dest"
fi
"$dest/bin/node" --input-type=module - "$prefix" "$stage" "$dest" "$bin" <<'JS'
import {symlinkSync, renameSync, writeFileSync} from 'node:fs';
const [prefix,stage,dest,bin]=process.argv.slice(2);
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
symlinkSync(dest,stage+'/current');
renameSync(stage+'/current',prefix+'/current');
const tmp=bin+'/mau.'+process.pid;
writeFileSync(tmp,'#!/bin/sh\n# mau-runtime-launcher\nexec '+quote(prefix+'/current/bin/mau')+' "$@"\n',{mode:0o755,flag:'wx'});
renameSync(tmp,bin+'/mau');
console.log(JSON.stringify({command:bin+'/mau',runtime:dest}));
JS
