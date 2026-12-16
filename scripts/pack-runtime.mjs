#!/usr/bin/env node
// Run after bootstrap and both builds, on the target architecture.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  createReadStream,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  copyFileSync,
  chmodSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { readPin, root, components, integrity, archive } from "./kit.mjs";

process.chdir(fileURLToPath(root));
const platform = process.platform + "-" + process.arch;
if (!["darwin-arm64", "linux-x64"].includes(platform) || process.versions.node.split(".")[0] !== "24")
  throw Error("Build on darwin-arm64 or linux-x64 with Node 24.");
const pin = await readPin();
const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
const includes = new Set();
for (const [id, { name }] of Object.entries(components)) {
  const hash = await integrity(archive(id));
  const installed = packages["node_modules/" + name];
  if (hash !== pin.integrity[id] || installed?.integrity !== hash || installed.version !== pin.version)
    throw Error("component_archive_integrity_mismatch: " + id);
  add("node_modules/" + name);
}
// Walk the locked production graph including Kit (development dependencies in a checkout).
// Include nested copies with their parent. Never take the entire checkout or a local .bin symlink.
function add(path) {
  if (includes.has(path)) return;
  const entry = packages[path];
  if (!entry || !existsSync(join(path, "package.json"))) throw Error("Missing " + path);
  const actual = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
  if (path && actual.version !== entry.version) throw Error("Stale " + path);
  includes.add(path);
  for (const name of Object.keys({ ...entry.dependencies, ...entry.peerDependencies, ...entry.optionalDependencies })) {
    let current = path,
      found = false;
    for (;;) {
      const dep = join(current, "node_modules", name);
      if (packages[dep] && existsSync(dep)) {
        add(dep);
        found = true;
        break;
      }
      if (!current) break;
      current = current.split("node_modules/").slice(0, -1).join("node_modules/").replace(/\/$/, "");
    }
    if (!found && !entry.optionalDependencies?.[name] && !entry.peerDependenciesMeta?.[name]?.optional)
      throw Error("Missing dependency " + name + " of " + path);
  }
}
add("");
const output = resolve(process.argv[2] ?? ".packages");
mkdirSync(output, { recursive: true });
const destination = join(output, "mau-" + platform + ".tar.gz");
const stage = mkdtempSync(join(tmpdir(), "mau-runtime-"));
try {
  mkdirSync(join(stage, "bin"));
  copyFileSync(process.execPath, join(stage, "bin/node"));
  copyFileSync(resolve(dirname(process.execPath), "../LICENSE"), join(stage, "LICENSE.node"));
  writeFileSync(
    join(stage, "bin/mau"),
    '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)\nexport PATH="$base/bin:$PATH"\nexec "$base/bin/node" "$base/dist/cli.js" "$@"\n',
  );
  chmodSync(join(stage, "bin/mau"), 0o755);
  const desktop = platform === "darwin-arm64";
  if (desktop) {
    execFileSync("bash", ["macos/build.sh", "--no-install"], {
      env: { ...process.env, MAU_PORTABLE_BUILD: "1", MAU_DESKTOP_URL: "", MAU_DESKTOP_DIR: "", MAU_LAUNCH_AGENT_LABEL: "" },
      stdio: "inherit",
    });
    mkdirSync(join(stage, "macos"));
    const app = join(stage, "macos/Mau.app");
    execFileSync("ditto", ["macos/build/Mau.app", app]);
    execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
  }
  const files = [
    "package.json",
    "components.json",
    "config/starter-teams.json",
    "config/model-prices.json.gz",
    "dist",
    "web/dist",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES",
    ...[...includes].filter((path) => path && path.split("node_modules/").length === 2).sort(),
  ];
  for (const entry of [
    "web/dist/index.html",
    "web/dist/version.json",
    "dist/main.js",
    "dist/cli.js",
    "node_modules/@olorinm/agent-host/dist/service/cli.js",
  ])
    if (!existsSync(entry)) throw Error("Missing " + entry);
  const ownerArgs = desktop
    ? ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
    : ["--owner=0", "--group=0", "--numeric-owner"];
  execFileSync("tar", [...ownerArgs, "-czf", destination, ...files, "-C", stage, "bin", "LICENSE.node", ...(desktop ? ["macos/Mau.app"] : [])], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stdio: "inherit",
  });
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(destination)) hash.update(chunk);
  writeFileSync(destination + ".sha256", hash.digest("hex") + "  mau-" + platform + ".tar.gz\n");
  console.log(JSON.stringify({ destination, platform, kit: pin.revision, packages: includes.size - 1 }));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
