import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { activateRuntime, compareVersions, SelfUpdate } from "../src/cli/self-update.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const file = `mau-${process.platform}-${process.arch}.tar.gz`;
const repo = "https://github.com/Olorinm/mau/releases/download/";
const api = "https://api.github.com/repos/Olorinm/mau/releases?per_page=20";
const tag = "v0.1.0-alpha.100";
function release(version: string) {
  return { tag_name: version, draft: false, prerelease: true, body: 'quoted "draft":false { [ ] }',
    assets: [file, file + ".sha256"].map(name => ({ name, browser_download_url: repo + version + "/" + name })) };
}

function runtime(path: string, version: string) {
  for (const name of ["bin", "web/dist", "dist"]) mkdirSync(join(path, name), { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(path, "web/dist/version.json"), JSON.stringify({ buildId: "build-" + version }));
  writeFileSync(join(path, "dist/main.js"), "");
  writeFileSync(join(path, "bin/mau"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(path, "bin/node"), '#!/bin/sh\nexec "$TEST_NODE" "$@"\n', { mode: 0o755 });
}

function installed() {
  const prefix = realpathSync(mkdtempSync(join(tmpdir(), "mau-update-")));
  cleanup.push(() => rmSync(prefix, { recursive: true, force: true }));
  const root = join(prefix, "releases", "a".repeat(64));
  runtime(root, "0.1.0-alpha.90");
  vi.stubEnv("MAU_APP_DIR", join(prefix, "Applications"));
  const link = join(prefix, "current");
  symlinkSync(root, link);
  return { prefix, root, link };
}

async function fixture() {
  const paths = installed();
  const build = join(paths.prefix, "build");
  runtime(build, tag.slice(1));
  if (process.platform === "darwin") {
    const app = join(build, "macos/Mau.app");
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(app, "Contents/MacOS/Mau"), readFileSync("/usr/bin/true"), { mode: 0o755 });
    writeFileSync(join(app, "Contents/Info.plist"), `<plist version="1.0"><dict>
      <key>CFBundleExecutable</key><string>Mau</string>
      <key>CFBundleIdentifier</key><string>com.local.mau.desktop</string>
      <key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
    execFileSync("codesign", ["--force", "--sign", "-", app], { stdio: "pipe" });
  }
  const archive = execFileSync("tar", ["-czf", "-", "-C", build, "."], { maxBuffer: 8_000_000 });
  const hash = createHash("sha256").update(archive).digest("hex");
  const invalid = release("v2.0.0");
  invalid.assets[0]!.browser_download_url = "https://github.com.example.org/invalid";
  const records = [{ ...release("v4.0.0"), draft: true }, { ...release("v3.0.0"), assets: release(tag).assets.slice(1) },
    invalid, release(tag), release("v0.1.0-alpha.91")];
  const calls: string[] = [];
  const mock = { checksum: hash, records };
  const server = createServer((req, res) => {
    const url = req.url!.slice(1);
    calls.push(url);
    if (url === api) res.end(JSON.stringify(mock.records.slice(0, 20)));
    else if (url === api + "&page=2") res.end(JSON.stringify(mock.records.slice(20)));
    else if (url === repo + tag + "/" + file) res.end(archive);
    else if (url === repo + tag + "/" + file + ".sha256") res.end(mock.checksum + "  " + file);
    else res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const base = "http://127.0.0.1:" + address.port + "/";
  const updater = new SelfUpdate(paths.link, (url, init) => fetch(base + url, init));
  return { ...paths, hash, mock, calls, base, updater };
}

it("compares SemVer precedence with numeric pre-release identifiers and ignores build metadata", () => {
  const ordered = ["0.1.0-alpha.9", "0.1.0-alpha.90", "0.1.0-alpha.100", "0.1.0-beta", "0.1.0", "0.1.1-a"];
  ordered.slice(1).forEach((value, i) => expect(compareVersions(value, ordered[i]!)).toBeGreaterThan(0));
  expect(compareVersions("1.0.0+a", "1.0.0+b")).toBe(0);
  expect(() => compareVersions("1.0.0-alpha.001", "1.0.0")).toThrow();
});

it("skips checkout paths without scheduling work, downloading or changing current", async () => {
  const { root, link } = installed();
  mkdirSync(join(root, ".git"));
  const fetcher = vi.fn();
  const updater = new SelfUpdate(root, fetcher);
  expect(updater.start(() => true)).toBeUndefined();
  expect(await updater.update()).toMatchObject({ status: "source_install" });
  expect(fetcher).not.toHaveBeenCalled();
  expect(realpathSync(link)).toBe(root);
});

it("consults the live preference after startup and every six hours until closed", async () => {
  vi.useFakeTimers();
  const updater = new SelfUpdate(installed().root);
  const update = vi.spyOn(updater, "update").mockResolvedValue(updater.status());
  let enabled = false;
  const close = updater.start(() => enabled)!;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(update).not.toHaveBeenCalled();
  enabled = true;
  await vi.advanceTimersByTimeAsync(6 * 3600_000 - 1);
  expect(update).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(update).toHaveBeenCalledOnce();
  close();
  await vi.advanceTimersByTimeAsync(6 * 3600_000);
  expect(update).toHaveBeenCalledOnce();
});

it("checks without staging, rejects bad checksums, switches only verified releases and never rolls back", async () => {
  const { mock, updater, calls, hash, link, root, prefix } = await fixture();
  expect(await updater.update(true)).toMatchObject({ status: "available", targetVersion: tag.slice(1) });
  expect(calls).toEqual([api]);
  mock.checksum = "f".repeat(64);
  await expect(updater.update()).rejects.toThrow("runtime_checksum_mismatch");
  expect(realpathSync(link)).toBe(root);
  expect(updater.status()).toMatchObject({ failure: "download" });
  mock.checksum = hash;
  expect(await updater.update()).toMatchObject({ status: "ready", targetVersion: tag.slice(1), readyAt: expect.any(String) });
  expect(realpathSync(link)).toBe(join(prefix, "releases", hash));
  if (process.platform === "darwin") execFileSync("codesign", ["--verify", join(prefix, "Applications/Mau.app")]);
  activateRuntime(prefix, root, true);
  mock.records = [release("v0.1.0-alpha.91")];
  expect(await updater.update()).toEqual(updater.status());
  expect(realpathSync(link)).toBe(join(prefix, "releases", hash));
}, 30_000);

it("uses ordered releases and bypasses release discovery for a pinned tag", async () => {
  const { prefix, base, calls, mock } = await fixture();
  const bin = join(prefix, "test-bin");
  mkdirSync(bin);
  // Redirect the production HTTPS requests only in this subprocess.
  writeFileSync(join(bin, "curl"), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in https://*) url=$1 ;; -o) shift; out=$1 ;; esac
  shift
done
exec /usr/bin/curl -fsS "${base}$url" -o "$out"
`, { mode: 0o755 });
  const install = (version: string) => promisify(execFile)("sh", ["scripts/install.sh"], { env: {
    PATH: bin + ":/usr/bin:/bin", HOME: prefix, MAU_VERSION: version, TEST_NODE: process.execPath,
  } });
  mock.records = [...mock.records.slice(0, 3), ...Array.from({length: 17}, () => release("v0.1.0-alpha.99")), ...mock.records.slice(3)];
  await install("");
  const assets = [repo + tag + "/" + file, repo + tag + "/" + file + ".sha256"];
  expect(calls.splice(0)).toEqual([api, api + "&page=2", ...assets]);
  await install(tag);
  expect(calls.splice(0)).toEqual(assets);
  mock.records = mock.records.slice(0, 3);
  await expect(install("")).rejects.toThrow("No complete Mau release");
  expect(calls).toEqual([api]);
}, 30_000);

it("isolates stable and preview tracks across pages and excludes releases marked as previews from stable", async () => {
  const {root} = installed();
  const stable = { ...release("v0.2.0"), prerelease: false };
  const request = async (url: string | URL | Request) => Response.json(String(url) === api
    ? Array.from({length: 20}, () => release("v0.5.0-rc.1"))
    : [release("v2.0.0"), stable, release("v0.5.0-rc.10")]);
  expect(await new SelfUpdate(root, request).update(true)).toMatchObject({targetVersion:"0.5.0-rc.10"});
  runtime(root, "0.1.0");
  expect(await new SelfUpdate(root, request).update(true)).toMatchObject({targetVersion:"0.2.0"});
});

it("keeps version lookup failures visible and never selects a track by guessing", async () => {
  const {root} = installed();
  writeFileSync(join(root, "package.json"), "{}");
  const request = vi.fn();
  const updater = new SelfUpdate(root, request);
  expect(await updater.update()).toMatchObject({status:"unavailable"});
  expect(request).not.toHaveBeenCalled();
});
