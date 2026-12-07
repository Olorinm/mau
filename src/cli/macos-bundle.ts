import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

export const bundleId = "com.local.mau.desktop";

/** An absent .app is an install destination. An existing one must be Mau before it can be replaced or removed. */
export function existingMauBundle(path: string): boolean {
  const info = join(path, "Contents", "Info.plist");
  if (extname(path).toLowerCase() !== ".app") throw new Error("Expected a Mau .app destination: " + path);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.isDirectory() && lstatSync(join(path, "Contents", "MacOS", "Mau"), { throwIfNoEntry: false })?.isFile()) {
    const id = spawnSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", "--", info], { encoding: "utf8" });
    if (id.status === 0 && id.stdout.trim() === bundleId) return true;
  }
  throw new Error("Refusing to replace or remove a path that is not Mau.app: " + path);
}

export function installMauBundle(source: string, path: string) {
  const destination = resolve(path);
  existingMauBundle(destination);
  mkdirSync(dirname(destination), { recursive: true });
  const stage = mkdtempSync(join(dirname(destination), ".mau-install-"));
  const next = join(stage, "Mau.app"), previous = join(stage, "previous.app");
  try {
    cpSync(source, next, { recursive: true, verbatimSymlinks: true });
    if (!existingMauBundle(next)) throw new Error("Missing built Mau.app");
    if (existingMauBundle(destination)) renameSync(destination, previous);
    try { renameSync(next, destination); }
    catch (error) {
      if (existsSync(previous)) renameSync(previous, destination);
      throw error;
    }
    if (existingMauBundle(previous)) rmSync(previous, { recursive: true });
  } finally {
    rmSync(next, { recursive: true, force: true });
    // Leave a previous bundle recoverable if restoring it also failed.
    if (!existsSync(previous)) rmdirSync(stage);
  }
}
