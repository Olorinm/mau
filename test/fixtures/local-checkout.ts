import { afterEach, inject } from "vitest";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type CliRun } from "./edge.js";
import { codexAuth } from "./deployment.js";

export const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
export const repository = fileURLToPath(new URL("../../", import.meta.url));
export const temporary = () => { const d = mkdtempSync(join(tmpdir(), "mau-local-test-")); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };
/**
 * A checkout as `mau local` needs one: the CLI and the server built from this source, with the examples, the pin, the
 * pinned archives and the installed packages of this repository, and a `docker` that answers like a running engine.
 */
export function localCheckout(installed = false) {
  const prefix = realpathSync(temporary()), root = installed ? join(prefix, "releases", "a".repeat(64)) : prefix;
  if (installed) {
    mkdirSync(root, { recursive: true });
    symlinkSync(root, join(prefix, "current"));
  }
  const bin = join(root, "bin"), home = join(root, "home");
  cpSync(inject("cliDist"), join(root, "dist"), { recursive: true });
  for (const path of ["node_modules", "examples", "components.json", ".packages", "package.json"]) symlinkSync(join(repository, path), join(root, path));
  mkdirSync(bin); mkdirSync(join(home, ".codex"), { recursive: true });
  if (installed) {
    symlinkSync(process.execPath, join(bin, "node"));
    writeFileSync(join(bin, "mau"), `#!/bin/sh\nexec "${process.execPath}" "${root}/dist/cli.js" "$@"\n`, { mode: 0o755 });
  }
  const docker = (script: string) => writeFileSync(join(bin, "docker"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  docker("echo 29.0.0");
  writeFileSync(join(home, ".codex", "auth.json"), codexAuth());
  const env = (extra: Record<string, string> = {}) => ({ PATH: bin, HOME: home, MAU_CONFIG_DIR: join(root, "config"), ...extra });
  const parse = (text: string | undefined) => { try { return JSON.parse(text ?? ""); } catch { return undefined; } };
  const run = async (args: string[], extra?: Record<string, string>): Promise<CliRun> => {
    const result = await promisify(execFile)(process.execPath, [join(root, "dist/cli.js"), ...args], { env: env(extra) }).then(
      (done) => ({ code: 0, ...done }), (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? -1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
    return { ...result, json: parse(result.stdout), error: result.code === 0 ? undefined : parse(result.stderr.trimEnd().split("\n").at(-1)) };
  };
  /** Starts `mau local` and waits for its one JSON document. */
  const start = async (args: string[], extra?: Record<string, string>) => {
    const child = spawn(process.execPath, [join(root, "dist/cli.js"), "local", ...args], { env: env(extra), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exited = new Promise<number>((resolve) => child.once("exit", (code) => resolve(code ?? -1)));
    cleanup.push(async () => { child.kill("SIGKILL"); await exited; });
    for (const deadline = Date.now() + 60_000; parse(stdout) === undefined;) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error("mau_local_did_not_start: " + stderr);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { ready: parse(stdout), stderr: () => stderr, stdout: () => stdout, stop: async (signal: NodeJS.Signals) => { child.kill(signal); return exited; } };
  };
  return { root, home, docker, run, start };
}
export const freePort = async () => {
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return String(port);
};
