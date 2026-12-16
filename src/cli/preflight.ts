import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findCodex } from "./codex.js";
const run = promisify(execFile);
export const warnings = ["Native partners run without container isolation and can use your files, credentials and network."];
export async function installedKernels() {
  const { availableKernels } = await import("@olorinm/agent-host/server");
  const installed = new Set<string>(await availableKernels());
  const codex = findCodex();
  if (codex) installed.add("codex");
  return { installed, codex };
}
export async function preflight() {
  const { installed, codex } = await installedKernels();
  const kernels = await Promise.all(
    [...new Set(["agy", "codex", "claude", ...installed])].map(async (kernel) => {
      let auth = "unknown";
      if (installed.has(kernel)) {
        try {
          if (kernel === "codex") {
            await run(codex?.command ?? "codex", ["login", "status"], { timeout: 4000 });
            auth = "authenticated";
          } else if (kernel === "claude") {
            const { stdout } = await run("claude", ["auth", "status", "--json"], { timeout: 4000 });
            const { loggedIn } = JSON.parse(stdout);
            if (typeof loggedIn === "boolean") auth = loggedIn ? "authenticated" : "unauthenticated";
          }
        } catch (error) {
          const { stdout, stderr } = error as { stdout?: string; stderr?: string };
          if (/not logged in|"loggedIn"\s*:\s*false/i.test([stdout, stderr].join(" "))) auth = "unauthenticated";
        }
      }
      return { kernel, installed: installed.has(kernel), auth, modelSource: "unknown" };
    }),
  );
  const docker = await run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 3000 }).then(
    () => true,
    () => false,
  );
  return { node: process.versions.node, docker, kernels, warnings, recommendedMode: "native" };
}
