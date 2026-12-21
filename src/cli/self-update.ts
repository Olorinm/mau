// Shared by the bundled installer, the standalone CLI (Node built-ins only) and the local service.
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { privateFile } from "../files.js";
import { installMauBundle } from "./macos-bundle.js";
import { serverBuild, webBuild } from "./restart-probe.js";
import { base, boundedText, compareVersions, getRelease, manifestURL, newest, parseManifest, parts, type Manifest } from "./release-manifest.js";
export { compareVersions } from "./release-manifest.js";
const repository = "Olorinm/mau";
const releases = "https://api.github.com/repos/" + repository + "/releases?per_page=100";
const digest = /^[a-f0-9]{64}$/;
const runtimeRoot = fileURLToPath(new URL("../../", import.meta.url));
const file = "mau-" + process.platform + "-" + process.arch + ".tar.gz";

function version(root: string): string {
  const value = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  if (typeof value !== "string" || !parts(value)) throw Error("invalid_runtime_version");
  return value;
}

function releaseRoot(path: string) {
  return digest.test(basename(path)) && basename(dirname(path)) === "releases" &&
    !existsSync(join(path, ".git")) && existsSync(join(path, "bin/node")) && existsSync(join(path, "bin/mau"));
}

export function installPrefix(root: string) {
  const path = realpathSync(root);
  if (!releaseRoot(path)) return;
  const prefix = dirname(dirname(path));
  const link = join(prefix, "current");
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const active = realpathSync(link);
  if (dirname(active) === dirname(path) && releaseRoot(active)) return prefix;
}

export function desktopPath(prefix?: string) {
  const config = prefix && join(prefix, "desktop.json");
  const saved = config && existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).directory : undefined;
  return resolve(process.env.MAU_APP_DIR || saved || join(homedir(), "Applications"), "Mau.app");
}

// Serialize just the commit. Two downloaders may finish out of order. Always re-read current under the lock.
export function activateRuntime(prefix: string, dest: string, upgrade = false) {
  const lock = join(prefix, ".activate.lock"), link = join(prefix, "current");
  const temporary = join(prefix, ".current-" + randomUUID());
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    const entry = lstatSync(link, { throwIfNoEntry: false });
    if (entry && !entry.isSymbolicLink()) throw Error("invalid_runtime_link");
    if (upgrade && compareVersions(version(dest), version(link)) <= 0) return;
    symlinkSync(dest, temporary);
    const app = join(dest, "macos/Mau.app");
    if (process.platform === "darwin" && (upgrade || existsSync(app))) {
      const target = desktopPath(prefix);
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
      installMauBundle(app, target);
      privateFile(join(prefix, "desktop.json"), { directory: dirname(target) });
    }
    renameSync(temporary, link);
  } finally {
    rmSync(temporary, { force: true });
    rmSync(lock, { force: true });
  }
}

export class SelfUpdate {
  readonly prefix;
  readonly currentVersion;
  readonly runningBuild;
  constructor(private root = runtimeRoot, private request = fetch) {
    this.runningBuild = serverBuild(root);
    this.prefix = installPrefix(root);
    try { this.currentVersion = version(root); }
    catch { this.currentVersion = ""; }
  }

  sourceTarget() {
    if (this.prefix || !this.runningBuild) return;
    const target = serverBuild(this.root);
    if (target && target.buildId !== this.runningBuild.buildId) return target;
  }

  private failure: "check" | "download" | undefined;
  status() {
    const status = this.readStatus();
    return this.failure ? { ...status, failure: this.failure } : status;
  }

  private readStatus() {
    const currentVersion = this.currentVersion;
    if (!currentVersion) return { status: "unavailable", currentVersion } as const;
    if (!this.prefix) return { status: "source_install", currentVersion } as const;
    const link = join(this.prefix, "current");
    let targetVersion: string;
    try { targetVersion = version(link); }
    catch { return { status: "unavailable", currentVersion } as const; }
    if (compareVersions(targetVersion, currentVersion) > 0)
      return { status: "ready", currentVersion, targetVersion, readyAt: lstatSync(link).mtime.toISOString() } as const;
    return { status: "current", currentVersion } as const;
  }

  expected() {
    return this.prefix ? webBuild(join(this.prefix, "current/web/dist")) : null;
  }

  async update(checkOnly = false, signal = new AbortController().signal) {
    let phase: "check" | "download" = "check";
    try {
      const result = await this.prepare(checkOnly, signal, () => { phase = "download"; });
      this.failure = undefined;
      return result;
    } catch (error) {
      this.failure = phase;
      throw error;
    }
  }

  private async prepare(checkOnly: boolean, signal: AbortSignal, downloading: () => void) {
    const prefix = this.prefix;
    if (!prefix || !this.currentVersion) return this.readStatus();
    const get = (url:string, timeout=30000, api=false) =>
      getRelease(this.request,url,AbortSignal.any([signal,AbortSignal.timeout(timeout)]),api);
    const state = this.readStatus(), preview = !!parts(this.currentVersion)!.pre.length;
    const platform = process.platform+"-"+process.arch;
    let manifest:Manifest|undefined;
    try {
      manifest = parseManifest(JSON.parse(await boundedText(await get(manifestURL,10000))));
    } catch { signal.throwIfAborted(); }
    let targetVersion:string, sha256:string|undefined;
    if (manifest) {
      const track = preview ? manifest.preview : manifest.stable;
      if (!track) return state;
      const asset = track.platforms[platform];
      if (!asset) throw Error("runtime_release_unavailable");
      targetVersion = track.version;
      sha256 = asset.sha256;
    } else {
      for (let page=1; ; page++) {
        if (page>50) throw Error("runtime_release_page_limit");
        const rows = await (await get(page===1 ? releases : releases+"&page="+page,30000,true)).json();
        if (!Array.isArray(rows)) throw Error("invalid_release_list");
        const release = newest(rows,preview,[platform]);
        if (release) { targetVersion = release.tag_name.slice(1); break; }
        if (rows.length<100) throw Error("runtime_release_unavailable");
      }
    }
    const url = base+"v"+targetVersion+"/"+file;
    if (compareVersions(targetVersion, state.targetVersion ?? state.currentVersion) <= 0) return state;
    if (checkOnly) return { status: "available", currentVersion: this.currentVersion, targetVersion } as const;
    downloading();
    const expected = (await boundedText(await get(url + ".sha256"),4096)).trim().split(/\s+/)[0]!;
    if (!digest.test(expected)) throw Error("invalid_runtime_checksum");
    if (sha256 && sha256 !== expected) throw Error("runtime_checksum_mismatch");
    const stage = mkdtempSync(join(prefix, ".update-"));
    try {
      const archive = join(stage, file), extracted = join(stage, "runtime");
      const hash = createHash("sha256");
      const response = await get(url, 600_000);
      await pipeline(response.body!, async function* (chunks) {
        for await (const chunk of chunks) { hash.update(chunk); yield chunk; }
      }, createWriteStream(archive), { signal });
      if (hash.digest("hex") !== expected) throw Error("runtime_checksum_mismatch");
      mkdirSync(extracted);
      await promisify(execFile)("tar", ["-xzf", archive, "-C", extracted], { signal });
      const dest = join(prefix, "releases", expected);
      if (version(extracted) !== targetVersion || !webBuild(join(extracted, "web/dist")) ||
          !existsSync(join(extracted, "dist/main.js"))) throw Error("invalid_runtime_archive");
      await promisify(execFile)(join(extracted, "bin/mau"), ["--version"], { signal, timeout: 30_000 });
      signal.throwIfAborted();
      if (!existsSync(dest)) renameSync(extracted, dest);
      if (realpathSync(dest) !== dest || version(dest) !== targetVersion || !releaseRoot(dest)) throw Error("invalid_runtime_destination");
      activateRuntime(prefix, dest, true);
      return this.readStatus();
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }

  start(enabled: () => boolean, prices?: (signal: AbortSignal) => Promise<void>) {
    if (!this.prefix && !prices) return;
    const controller = new AbortController();
    const check = () => {
      void prices?.(controller.signal);
      if (this.prefix && enabled()) void this.update(false, controller.signal).catch(() => {
        if (!controller.signal.aborted) process.stderr.write('{"event":"mau.update_failed"}\n');
      });
    };
    let repeat: NodeJS.Timeout | undefined;
    const first = setTimeout(() => {
      check();
      repeat = setInterval(check, 6 * 3600_000).unref();
    }, 60_000).unref();
    return () => { clearTimeout(first); clearInterval(repeat); controller.abort(); };
  }
}
