import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext { cliDist: string }
}

/** One private build per service project. Each simulated installation gets its own real files. */
export default function setup(project: TestProject) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dist = mkdtempSync(join(tmpdir(), "mau-service-build-"));
  const clean = () => rmSync(dist, { force: true, recursive: true });
  try {
    execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json"),
      "--outDir", dist, "--declaration", "false", "--sourceMap", "false"], { stdio: "inherit" });
    for (const file of ["connector-cli.cjs", "default-agents.md", "ssh-environment.mjs"])
      copyFileSync(join(root, "src", file), join(dist, file));
    project.provide("cliDist", dist);
    return clean;
  } catch (error) { clean(); throw error; }
}
