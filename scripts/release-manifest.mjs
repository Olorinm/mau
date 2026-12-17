import {readFileSync, writeFileSync} from "node:fs";
import {buildManifest} from "../src/cli/release-manifest.ts";

const pages = JSON.parse(readFileSync(0, "utf8"));
if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw Error("invalid_release_pages");
const manifest = await buildManifest(pages.flat());
writeFileSync("manifest.json", JSON.stringify(manifest)+"\n");
