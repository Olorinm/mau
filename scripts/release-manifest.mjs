import { readFileSync, writeFileSync } from "node:fs";
import { buildManifest, newest, parseManifest, platforms } from "../src/cli/release-manifest.ts";

const [mode, previous] = process.argv.slice(2);
let manifest;
if (mode === "merge") {
  const old = previous ? parseManifest(JSON.parse(readFileSync(previous, "utf8"))) : null;
  // The JSON literal null means a successful check found no eligible release (e.g. deletion).
  // An empty output is a failed check. Never substitute its unverified candidate.
  const { STABLE, PREVIEW } = process.env;
  if (!STABLE && !PREVIEW) throw Error("no_verified_release_track");
  manifest = parseManifest({
    v: 1, generatedAt: new Date().toISOString(),
    stable: STABLE ? JSON.parse(STABLE) : old?.stable ?? null,
    preview: PREVIEW ? JSON.parse(PREVIEW) : old?.preview ?? null,
  });
} else {
  const pages = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw Error("invalid_release_pages");
  const records = pages.flat();
  if (mode === undefined) manifest = await buildManifest(records);
  else {
    if (mode !== "stable" && mode !== "preview") throw Error("invalid_release_track");
    const selected = newest(records, mode === "preview", platforms);
    manifest = await buildManifest(selected ? [selected] : []);
  }
}
writeFileSync("manifest.json", JSON.stringify(manifest) + "\n");
