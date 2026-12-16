import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as discovery from "../src/cli/codex.js";
import { nativeConfig } from "../src/cli/native-config.js";
import { preflight } from "../src/cli/preflight.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "mau codex "));
  roots.push(root);
  const applications = [join(root, "Applications"), join(root, "Home", "Applications")];
  const bin = join(root, "bin");
  const install = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\n[ "$*" = "login status" ] || exit 1\n', { mode: 0o755 });
    return path;
  };
  return { applications, bin, install, options: { applications, platform: "darwin" as const, path: bin } };
}
const chatgpt = "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const codexApp = "Codex.app/Contents/Resources/codex";
it("prefers executable PATH files, then ChatGPT and Codex bundles on macOS only", () => {
  const { applications, bin, install, options } = setup();
  const candidates = [join(bin, "codex"), ...[chatgpt, codexApp].flatMap((file) => applications.map((root) => join(root, file)))];
  candidates.forEach(install);
  for (const command of candidates) {
    expect(discovery.findCodex(options)).toEqual({ command, desktop: command !== candidates[0] });
    chmodSync(command, 0o644);
    expect(discovery.findCodex({ ...options, platform: "linux" })).toBeUndefined();
  }
  expect(discovery.findCodex(options)).toBeUndefined();
  mkdirSync(join(bin, "sub", "codex"), { recursive: true });
  expect(discovery.findCodex({ ...options, path: join(bin, "sub") })).toBeUndefined();
});
it("checks login through the desktop executable, writes it only for a missing runtime and respects custom commands", async () => {
  const { applications, bin, install, options } = setup();
  const command = install(join(applications[1]!, chatgpt));
  vi.stubEnv("PATH", bin);
  const find = discovery.findCodex;
  vi.spyOn(discovery, "findCodex").mockImplementation(() => find(options));
  const status = async () => (await preflight()).kernels.find((entry) => entry.kernel === "codex");
  expect(await status()).toMatchObject({ installed: true, auth: "authenticated" });
  writeFileSync(command, "#!/bin/sh\necho 'Not logged in' >&2\nexit 1\n");
  expect((await status())?.auth).toBe("unauthenticated");
  const start = async (runtimes: unknown[]) => {
    const previous = new Map([["native-host.json", Buffer.from(JSON.stringify({ runtimes }))]]);
    const { files } = await nativeConfig(previous, "owner");
    return JSON.parse(new Map(files).get("native-host.json")!.toString()).runtimes.filter((r: { kernel: string }) => r.kernel === "codex");
  };
  expect(await start([])).toMatchObject([{ id: "codex", command }]);
  const custom = { id: "work", kernel: "codex", cwd: ".", command: "/custom/bin/codex" };
  expect(await start([custom])).toMatchObject([custom]);
  expect((await start([{ id: "work", kernel: "codex", cwd: "." }]))[0]).not.toHaveProperty("command");
  install(join(bin, "codex"));
  expect((await start([]))[0]).not.toHaveProperty("command");
  expect(process.env.PATH).toBe(bin);
});
