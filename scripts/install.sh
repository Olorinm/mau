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
manifest_hash= tag= current= channel=fresh
if [ -f "$prefix/current/package.json" ]; then
  current=$("$prefix/current/bin/node" -p 'require(process.argv[1]).version' "$prefix/current/package.json")
  case "${current%%+*}" in *-*) channel=preview ;; *) channel=stable ;; esac
fi
# Share SemVer precedence across both discovery paths. No Node or jq needed to bootstrap.
cat >"$stage/semver.awk" <<'AWK'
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
        if (n==3 || m==3) return n==3 && m>3
        return n>m
      }
AWK
if [ -n "${MAU_ARCHIVE_DIR:-}" ]; then
  cp "$MAU_ARCHIVE_DIR/$file" "$MAU_ARCHIVE_DIR/$file.sha256" "$stage/"
else
  releases=https://github.com/Olorinm/mau/releases
  download() {
    curl -q --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 10 --max-time 600 --retry 3 "$1" -o "$stage/$2"
  }
  manifest() {
    curl -q --proto '=https' --proto-redir '=https' -fsSL --max-time 10 --max-filesize 65536 \
      "$releases/download/manifest/manifest.json" -o "$stage/manifest.json" || return 1
    [ "$(wc -c <"$stage/manifest.json")" -le 65536 ] || return 1
    # Schema v1 contains objects, null, the number 1 and restricted ASCII strings only.
    cat >"$stage/manifest.awk" <<'AWK'
function fail() { exit 1 }
function take(c) {
  sub(/^[ \r\n\t]+/,"",data)
  if (substr(data,1,1)!=c) return 0
  data=substr(data,2)
  return 1
}
function str(   result) {
  sub(/^[ \r\n\t]+/,"",data)
  if (!match(data,/^"[A-Za-z0-9.+:-]+"/)) fail()
  result=substr(data,2,RLENGTH-2)
  data=substr(data,RLENGTH+1)
  return result
}
function object(path,level,    key,p,t) {
  if (level>4 || !take("{")) fail()
  do {
    key=str()
    p=path "/" key
    if ((p in fields) || !take(":")) fail()
    fields[p]=1
    sub(/^[ \r\n\t]+/,"",data)
    if (p=="/v") { if (!take("1")) fail() }
    else if (p=="/generatedAt") {
      t=str()
      if (t !~ /^[0-9][0-9][0-9][0-9]-(0[1-9]|1[012])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9][0-9][0-9])?Z$/) fail()
    } else if (p=="/stable" || p=="/preview") {
      if (substr(data,1,4)=="null") data=substr(data,5)
      else object(p,level+1)
    } else if (level==2 && key=="version") {
      val[p]="v" str()
      if (!valid(val[p]) || ((val[p] ~ /^v[0-9.]+-/) != (path=="/preview"))) fail()
    } else if ((level==2 && key=="platforms") || (level==3 && (key=="darwin-arm64" || key=="linux-x64"))) object(p,level+1)
    else if (level==4 && key=="file") {
      if (str() != "mau-" substr(path,index(path,"platforms/")+10) ".tar.gz") fail()
    } else if (level==4 && key=="sha256") {
      val[p]=str()
      if (length(val[p])!=64 || val[p] !~ /^[a-f0-9]+$/) fail()
    } else fail()
  } while (take(","))
  if (!take("}")) fail()
  if (level==1 && (!fields["/v"] || !fields["/generatedAt"] || !fields["/stable"] || !fields["/preview"])) fail()
  if (level==2 && (!fields[path "/version"] || !fields[path "/platforms"])) fail()
  if (level==3 && (!fields[path "/darwin-arm64"] || !fields[path "/linux-x64"])) fail()
  if (level==4 && (!fields[path "/file"] || !fields[path "/sha256"])) fail()
}
{ data=data $0 "\n" }
END {
  object("",1)
  if (data !~ /^[ \r\n\t]*$/) fail()
  if (channel=="fresh") channel=val["/stable/version"] ? "stable" : "preview"
  print val["/" channel "/version"] ":" val["/" channel "/platforms/" platform "/sha256"]
}
AWK
    LC_ALL=C awk -v platform="$platform" -v channel="$channel" -f "$stage/semver.awk" -f "$stage/manifest.awk" "$stage/manifest.json"
  }
  if [ -n "${MAU_VERSION:-}" ]; then
    tag=$MAU_VERSION
  elif result=$(manifest); then
    tag=${result%%:*}
    manifest_hash=${result#*:}
    if [ -z "$tag" ] && [ -n "$current" ]; then echo "No newer Mau release"; exit 0; fi
  else
    page=1
    stable= preview=
    while :; do
      [ "$page" -le 50 ] || { echo "Too many release pages" >&2; exit 1; }
      url='https://api.github.com/repos/Olorinm/mau/releases?per_page=100'
      if [ "$page" -gt 1 ]; then url="$url&page=$page"; fi
      token=${GITHUB_TOKEN:-${GH_TOKEN:-}}
      case "$token" in *[!A-Za-z0-9._-]*) echo "Invalid GitHub token" >&2; exit 1 ;; esac
      # Keep the credential out of process arguments and redirects.
      { if [ -n "$token" ]; then printf 'header = "Authorization: Bearer %s"\n' "$token"; fi; } |
        curl -q --config - --proto '=https' -fsS --max-time 30 "$url" -o "$stage/releases.json"
      cat >"$stage/api.awk" <<'AWK'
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
AWK
      result=$(LC_ALL=C awk -v file="$file" -v prefix="$releases/download/" -v stable="$stable" -v preview="$preview" \
        -f "$stage/semver.awk" -f "$stage/api.awk" "$stage/releases.json") || { echo "Invalid release list" >&2; exit 1; }
      count=${result%%:*}
      tags=${result#*:}
      stable=${tags%%:*}
      preview=${tags#*:}
      case "$channel" in
        stable|fresh) if [ -n "$stable" ]; then break; fi ;;
        preview) if [ -n "$preview" ]; then break; fi ;;
      esac
      [ "$count" -ge 100 ] || break
      page=$((page+1))
    done
    case "$channel" in
      stable) tag=$stable ;;
      preview) tag=$preview ;;
      fresh) tag=${stable:-$preview} ;;
    esac
  fi
  [ -n "$tag" ] || { echo "No complete Mau release for $platform" >&2; exit 1; }
  cat >"$stage/check.awk" <<'AWK'
BEGIN {
  if (!valid(tag) || (current!="" && !valid("v" current))) exit 1
  if (current!="" && newer("v" current,tag)) print "older"
  else if (current!="" && !newer(tag,"v" current)) print "same"
  else print "install"
}
AWK
  case "$tag" in *[!a-zA-Z0-9.+-]*) echo "Invalid release tag" >&2; exit 1 ;; esac
  action=$(LC_ALL=C awk -v tag="$tag" -v current="$current" -f "$stage/semver.awk" -f "$stage/check.awk") || { echo "Invalid release version" >&2; exit 1; }
  if [ "$action" = older ]; then echo "Refusing Mau downgrade" >&2; exit 1; fi
  if [ "$action" = same ] && [ -z "${MAU_VERSION:-}" ]; then echo "Mau is current"; exit 0; fi
  download "$releases/download/$tag/$file.sha256" "$file.sha256"
  if [ -n "$manifest_hash" ] && [ "$(awk 'NR==1 {print $1}' "$stage/$file.sha256")" != "$manifest_hash" ]; then
    echo "Mau manifest checksum mismatch" >&2; exit 1
  fi
  download "$releases/download/$tag/$file" "$file"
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
"$dest/bin/node" --input-type=module - "$prefix" "$stage" "$dest" "$bin" "$tag" <<'JS'
import {pathToFileURL} from 'node:url';
import {readFileSync, existsSync, symlinkSync, renameSync, writeFileSync} from 'node:fs';
const [prefix,stage,dest,bin,tag]=process.argv.slice(2);
const version = JSON.parse(readFileSync(dest+"/package.json","utf8")).version;
if (tag && "v"+version !== tag) throw Error("runtime_version_mismatch");
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
if (existsSync(dest+'/dist/cli/self-update.js')) {
  const { activateRuntime } = await import(pathToFileURL(dest+'/dist/cli/self-update.js'));
  activateRuntime(prefix, dest, existsSync(prefix+"/current/package.json"));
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
