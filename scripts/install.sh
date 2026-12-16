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
prefix=$(cd "$prefix" && pwd -P)
bin=$(cd "$bin" && pwd -P)
stage=$(mktemp -d "$prefix/.install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
file=mau-$platform.tar.gz
if [ -n "${MAU_ARCHIVE_DIR:-}" ]; then
  cp "$MAU_ARCHIVE_DIR/$file" "$MAU_ARCHIVE_DIR/$file.sha256" "$stage/"
else
  releases=https://github.com/Olorinm/mau/releases
  download() {
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$1" -o "$stage/$2"
  }
  pair() {
    download "$1/$file" "$file" && download "$1/$file.sha256" "$file.sha256"
  }
  if [ -n "${MAU_VERSION:-}" ]; then
    case "$MAU_VERSION" in v[0-9]*) ;; *) echo 'Expected a v-prefixed release tag' >&2; exit 1 ;; esac
    case "$MAU_VERSION" in *[!a-zA-Z0-9.+_-]*) exit 1 ;; esac
    pair "$releases/download/$MAU_VERSION"
  else
    channel=fresh
    if [ -f "$prefix/current/package.json" ]; then
      current=$("$prefix/current/bin/node" -p 'require(process.argv[1]).version' "$prefix/current/package.json")
      case "${current%%+*}" in *-*) channel=preview ;; *) channel=stable ;; esac
    fi
    # The bootstrap path has no Node dependency. Match self-update.ts SemVer and page boundaries.
    page=1
    stable= preview=
    while :; do
      [ "$page" -le 50 ] || { echo "Too many release pages" >&2; exit 1; }
      url='https://api.github.com/repos/Olorinm/mau/releases?per_page=20'
      if [ "$page" -gt 1 ]; then url="$url&page=$page"; fi
      download "$url" releases.json
      result=$(LC_ALL=C awk -v file="$file" -v prefix="$releases/download/" -v stable="$stable" -v preview="$preview" '
      function valid(v,    n,a,i) {
        if (v !~ /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?(\+[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$/) return 0
        sub(/\+.*/, "", v)
        if (!sub(/^[^-]*-/, "", v)) return 1
        n=split(v,a,/\./)
        for(i=1;i<=n;i++) if(a[i] ~ /^0[0-9]+$/) return 0
        return 1
      }
      function newer(a,b,    x,y,n,m,i,l,r) {
        if (b=="") return 1
        sub(/\+.*/, "", a); sub(/\+.*/, "", b)
        sub(/-/, ".", a); sub(/-/, ".", b)
        n=split(substr(a,2),x,/\./); m=split(substr(b,2),y,/\./)
        for (i=1;i<=n && i<=m;i++) {
          if ("x"x[i]=="x"y[i]) continue
          l=x[i] ~ /^[0-9]+$/; r=y[i] ~ /^[0-9]+$/
          if(l!=r) return r
          if(l && length(x[i])!=length(y[i])) return length(x[i])>length(y[i])
          return ("x"x[i] > "x"y[i])
        }
        return n>m
      }
      function token(t) {
        if (t=="{" || t=="[") {
          depth++
          if (depth==2) { count++; tag=draft=pre=""; for (k in urls) delete urls[k] }
          if (depth==3) assets=(key=="assets" && t=="[")
          if (depth==4) name=url=""
        } else if (t=="}" || t=="]") {
          if (depth==4 && assets && (name==file || name==file".sha256")) urls[name]=url
          if (depth==2 && draft=="false" && valid(tag)) {
            base=prefix tag
            if (urls[file]==base"/"file && urls[file".sha256"]==base"/"file".sha256") {
              if (tag ~ /^v[0-9.]+-/) { if (newer(tag,preview)) preview=tag }
              else if (pre!="true" && newer(tag,stable)) stable=tag
            }
          }
          depth--
        } else if (t==":") key=substr(prev,2,length(prev)-2)
        else if (prev==":") {
          if (depth==2) {
            if (key=="draft") draft=t
            if (key=="tag_name") tag=substr(t,2,length(t)-2)
            if (key=="prerelease") pre=t
          } else if (depth==4 && assets) {
            if (key=="name") name=substr(t,2,length(t)-2)
            if (key=="browser_download_url") url=substr(t,2,length(t)-2)
          }
        }
        prev=t
      }
      {
        while (match($0, /"([^"\\]|\\.)*"|[][{}:,]|[a-z0-9.-]+/)) {
          token(substr($0,RSTART,RLENGTH)); $0=substr($0,RSTART+RLENGTH)
        }
      }
      END { if (depth || prev!="]") exit 1; print (count+0) ":" stable ":" preview }
    ' "$stage/releases.json") || { echo "Invalid release list" >&2; exit 1; }
      count=${result%%:*}
      tags=${result#*:}
      stable=${tags%%:*}
      preview=${tags#*:}
      [ "$count" -ge 20 ] || break
      page=$((page+1))
    done
    case "$channel" in
      stable) tag=$stable ;;
      preview) tag=$preview ;;
      fresh) tag=${stable:-$preview} ;;
    esac
    [ -n "$tag" ] || { echo "No complete Mau release for $platform" >&2; exit 1; }
    pair "$releases/download/$tag"
  fi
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
import {pathToFileURL} from 'node:url';
import {existsSync, symlinkSync, renameSync, writeFileSync} from 'node:fs';
const [prefix,stage,dest,bin]=process.argv.slice(2);
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
if (existsSync(dest+'/dist/cli/self-update.js')) {
  const { activateRuntime } = await import(pathToFileURL(dest+'/dist/cli/self-update.js'));
  activateRuntime(prefix, dest);
} else {
  // Older tagged archives predate the desktop bundle and updater.
  symlinkSync(dest,stage+'/current');
  renameSync(stage+'/current',prefix+'/current');
}
const tmp=bin+'/mau.'+process.pid;
writeFileSync(tmp,'#!/bin/sh\n# mau-runtime-launcher\nexec '+quote(prefix+'/current/bin/mau')+' "$@"\n',{mode:0o755,flag:'wx'});
renameSync(tmp,bin+'/mau');
console.log(JSON.stringify({command:bin+'/mau',runtime:dest}));
JS
