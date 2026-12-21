// Publish only after tsc and all runtime resources have succeeded. No checkout paths
// or repository metadata are included in the distributable.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A failed in-place compile must not leave a previous ready build on offer.
if (process.argv.includes("--begin")) {
  rmSync("dist/build.json", { force: true });
  process.exit(0);
}

const hash = createHash("sha256");
const outputs = readdirSync("dist", { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.(?:m?js|md|json)$/.test(entry.name) && entry.name !== "build.json")
  .map(entry => join(entry.parentPath, entry.name)).sort();
for (const file of [...outputs, "package-lock.json"]) {
  const data = readFileSync(file);
  hash.update(JSON.stringify([file, data.length])).update(data);
}
const stamp = { buildId: hash.digest("hex"), builtAt: new Date().toISOString() };
const tmp = "dist/.build-" + process.pid;
writeFileSync(tmp, JSON.stringify(stamp) + "\n", { flag: "wx" });
renameSync(tmp, "dist/build.json");
