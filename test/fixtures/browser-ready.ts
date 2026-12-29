import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.MAU_DIAGNOSTICS_DIST ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
if (!existsSync(join(root, "index.html"))) throw new Error("Build the console with npm run build:web before browser tests.");
