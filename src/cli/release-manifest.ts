// Used by both the standalone client and the release job. Keep this module dependency-free.
export const base = "https://github.com/Olorinm/mau/releases/download/";
export const platforms = ["darwin-arm64", "linux-x64"] as const;
export const manifestURL = base + "manifest/manifest.json";
export const archive = (platform:string) => "mau-" + platform + ".tar.gz";

export function parts(version: string) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  const pre = match?.[4]?.split(".") ?? [];
  if (!match || match[0] !== version || pre.some(id => /^0\d+$/.test(id))) return;
  return { core: match.slice(1, 4), pre };
}

// Numeric identifiers compare by magnitude even beyond Number.MAX_SAFE_INTEGER.
export function compareVersions(a: string, b: string) {
  const left = parts(a), right = parts(b);
  if (!left || !right) throw Error("invalid_runtime_version");
  function compare(x: string[], y: string[]) {
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const l = x[i]!, r = y[i]!;
      if (l === r) continue;
      const numeric = /^\d+$/.test(l), other = /^\d+$/.test(r);
      if (numeric !== other) return numeric ? -1 : 1;
      if (numeric && l.length !== r.length) return l.length - r.length;
      return l < r ? -1 : 1;
    }
    return x.length - y.length;
  }
  return compare(left.core, right.core) || (left.pre.length && right.pre.length
    ? compare(left.pre, right.pre) : Number(!left.pre.length) - Number(!right.pre.length));
}

export type Release = {
  tag_name: string; draft: boolean; prerelease?: boolean;
  assets: { name:string; browser_download_url:string; digest?:string }[];
};
type Asset = {file:string; sha256:string};
type Track = {version:string; platforms:Record<string,Asset>};
export type Manifest = { v:1; generatedAt:string; stable:Track|null; preview:Track|null };

export function newest(records:Release[], preview:boolean, required:readonly string[]) {
  let selected:Release|undefined;
  for (const record of records) {
    if (record?.draft !== false || typeof record.tag_name !== "string" || !record.tag_name.startsWith("v") || !Array.isArray(record.assets)) continue;
    const version = record.tag_name.slice(1), parsed = parts(version);
    if (!parsed || !!parsed.pre.length !== preview || (!preview && record.prerelease) ||
        (selected && compareVersions(version, selected.tag_name.slice(1)) <= 0)) continue;
    if (required.every(platform => [archive(platform),archive(platform)+".sha256"].every(name =>
      record.assets.some(asset => asset?.name === name && asset.browser_download_url === base+record.tag_name+"/"+name))))
      selected = record;
  }
  return selected;
}

function exact(value:unknown, fields:readonly string[]): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value,key));
}

export function parseManifest(input:unknown): Manifest {
  const invalid = () => Error("invalid_release_manifest");
  if (!exact(input, ["v","generatedAt","stable","preview"]) || input.v !== 1 ||
      typeof input.generatedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input.generatedAt) ||
      !Number.isFinite(Date.parse(input.generatedAt))) throw invalid();
  for (const key of ["stable","preview"]) {
    const track = input[key];
    if (track === null) continue;
    if (!exact(track,["version","platforms"]) || typeof track.version !== "string" || !exact(track.platforms, platforms)) throw invalid();
    const parsed = parts(track.version);
    if (!parsed || !!parsed.pre.length !== (key === "preview")) throw invalid();
    for (const platform of platforms) {
      const asset = track.platforms[platform];
      if (!exact(asset,["file","sha256"]) || asset.file !== archive(platform) ||
          typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256)) throw invalid();
    }
  }
  return input as Manifest;
}

export async function boundedText(response:Response, max = 65536) {
  if (!response.body || Number(response.headers.get("content-length")) > max) {
    await response.body?.cancel();
    throw Error("release_metadata_too_large");
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(max);
  let used = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    if (used + value.length > max) {
      await reader.cancel();
      throw Error("release_metadata_too_large");
    }
    bytes.set(value,used);
    used += value.length;
  }
  return new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,used));
}

// Never send credentials to a download host or follow redirects to plaintext HTTP.
export async function getRelease(request:typeof fetch, url:string, signal:AbortSignal, api=false) {
  const token = api && (process.env.GITHUB_TOKEN || process.env.GH_TOKEN);
  for (let hops=0; hops<=5; hops++) {
    if (new URL(url).protocol !== "https:") throw Error("insecure_release_url");
    const response = await request(url,{signal,redirect:"manual",
      ...(token && new URL(url).origin === "https://api.github.com" ? {headers:{authorization:"Bearer "+token}} : {})});
    if (response.ok && response.body) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (![301,302,303,307,308].includes(response.status) || !location) throw Error("runtime_download_failed_"+response.status);
    url = new URL(location,url).href;
  }
  throw Error("too_many_release_redirects");
}

export async function buildManifest(records:Release[], request=fetch): Promise<Manifest> {
  const manifest:Manifest = {v:1,generatedAt:new Date().toISOString(),stable:null,preview:null};
  for (const key of ["stable","preview"] as const) {
    const selected = newest(records,key==="preview",platforms);
    if (!selected) continue;
    const track:Track = {version:selected.tag_name.slice(1),platforms:{}};
    for (const platform of platforms) {
      const file = archive(platform), asset = selected.assets.find(a => a.name === file)!;
      const checksum = await getRelease(request,base+selected.tag_name+"/"+file+".sha256",AbortSignal.timeout(15000));
      const sha256 = (await boundedText(checksum,4096)).trim().split(/\s+/)[0]!;
      if (asset.digest && asset.digest !== "sha256:"+sha256) throw Error("runtime_checksum_mismatch");
      track.platforms[platform] = {file,sha256};
    }
    manifest[key] = track;
  }
  return parseManifest(manifest);
}
