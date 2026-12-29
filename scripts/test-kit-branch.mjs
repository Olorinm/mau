#!/usr/bin/env node
// Test unpublished Agent Kit archives in a disposable copy. Do not change a release pin or an installed tree.
// From a clean Mau branch run node scripts/test-kit-branch.mjs ../agent-kit
import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { components, integrity, readPin, root } from "./kit.mjs";

if (process.argv.length !== 3) throw new Error("Provide the Agent Kit checkout path");
const kit = resolve(process.argv[2]);
const temp = await mkdtemp(join(tmpdir(), "mau-kit-test-"));
// Only the private disposable tree and its npm children use the package build mask.
process.umask(0o022);
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const install = ["ci", "--ignore-scripts", "--no-fund", "--no-audit"];
const copyTracked = async (source, target) => {
  const paths = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: source, encoding: "utf8" }).split("\0");
  for (const entry of paths) if (entry) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    await cp(join(source, path), join(target, path));
    if (entry.startsWith("100")) await chmod(join(target, path), entry.startsWith("100755") ? 0o755 : 0o644);
  }
};
try {
  const checkout = join(temp, "mau"), archives = join(checkout, ".packages");
  await copyTracked(fileURLToPath(root), checkout);
  await mkdir(archives, { recursive: true });
  const pin = await readPin();
  pin.revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: kit, encoding: "utf8" }).trim();
  for (const [name, component] of Object.entries(components)) {
    const pkg = join(temp, "kit", name);
    await copyTracked(join(kit, "packages", name), pkg);
    run(pkg, "npm", install);
    run(pkg, "npm", ["pack", "--silent", "--pack-destination", temp]);
    const source = join(temp, component.asset(pin.version));
    pin.integrity[name] = await integrity(source);
    await cp(source, join(archives, "agent-" + name + ".tgz"));
  }
  await cp(join(kit, "packages/host/test/fixtures/codex-server.mjs"), join(archives, "host-codex-server.mjs"));
  await writeFile(join(checkout, "components.json"), JSON.stringify(pin, null, 2) + "\n");
  for (const cwd of [checkout, join(checkout, "web")]) {
    const file = join(cwd, "package-lock.json");
    const lock = JSON.parse(await readFile(file, "utf8"));
    // Re-resolve each local archive and its nested dependencies together.
    for (const component of Object.values(components)) {
      const prefix = "node_modules/" + component.name;
      for (const key of Object.keys(lock.packages)) {
        if (key === prefix || key.startsWith(prefix + "/")) delete lock.packages[key];
      }
    }
    await writeFile(file, JSON.stringify(lock, null, 2) + "\n");
    run(cwd, "npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-fund", "--no-audit"]);
    run(cwd, "npm", install);
  }
  for (const script of ["typecheck", "build", "build:web"]) run(checkout, "npm", ["run", script]);
  run(checkout, process.execPath, ["scripts/verify-packages.mjs"]);
  run(checkout, "npm", ["test"]);
  run(checkout, "npm", ["run", "test:browser"]);
} finally { await rm(temp, { recursive: true, force: true }); }
