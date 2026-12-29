import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as discovery from "../../../src/cli/codex.js";
import { nativeConfig } from "../../../src/cli/native-config.js";
import { preflight, probeLogin } from "../../../src/cli/preflight.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "mau codex "));
  roots.push(root);
  vi.stubEnv("HOME",root);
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
  expect((await start([]))[0].command).toBe(join(bin,"codex"));
  expect(process.env.PATH).toBe(bin);
});

it("picks up a newly installed starter CLI and its login without recreating the local environment", async () => {
  const { EnvironmentManager, environmentOptionsSchema } = await import("../../../src/environments.js");
  const { StarterTeams } = await import("../../../src/starter-teams.js");
  const { bin, install } = setup();
  const root = dirname(bin);
  mkdirSync(bin);
  vi.stubEnv("PATH", bin);
  const find = discovery.findCodex;
  vi.spyOn(discovery, "findCodex").mockImplementation(() => find({path:bin, platform:"linux"}));
  const findTool = discovery.findTool;
  vi.spyOn(discovery, "findTool").mockImplementation(name => findTool(name, {path:bin, home:root, platform:"linux", bins:[join(root, ".local/bin")]}));
  const { mau, files } = await nativeConfig(new Map(), "owner", root);
  for (const [file, content] of files) writeFileSync(join(root, file), content);
  const service = { config: { serverName: "localhost" }, agents: () => [], create: vi.fn() };
  const env = new EnvironmentManager({} as never, service as never, environmentOptionsSchema.parse(mau.environments), root, root);
  const starter = new StarterTeams({ get: () => undefined } as never, env, {} as never, service, () => false, true, true, "owner");
  try {
    const before = await starter.plan("owner");
    expect(before.kernels).toEqual([]);
    expect(before.report.kernels.filter(k => ["agy", "claude", "codex"].includes(k.kernel)).every(k => !k.installed)).toBe(true);
    expect(env.profiles("owner").some(p => p.kernel === "agy")).toBe(false);
    const agy = install(join(root, ".local/bin/agy"));
    const claude = install(join(root, ".local/bin/claude"));
    writeFileSync(claude, '#!/bin/sh\necho \'{"loggedIn":true}\'\n');
    expect(env.profiles("owner").map(p => p.kernel)).toEqual(expect.arrayContaining(["agy", "claude"]));
    expect((await starter.plan("owner", false, false)).kernels).toContain("claude");
    writeFileSync(agy, "#!/bin/sh\nexit 1\n");
    expect((await preflight()).kernels.find(k => k.kernel === "agy")?.auth).toBe("unauthenticated");
    writeFileSync(agy, '#!/bin/sh\n[ "$*" = "login --status" ] || exit 1\n');
    install(join(bin, "codex"));
    expect((await starter.plan("owner")).kernels).not.toContain("agy");
    expect((await starter.plan("owner", true, false)).kernels).toEqual(expect.arrayContaining(["agy", "codex","claude"]));
    expect((await starter.plan("owner")).seats[0]).toMatchObject({ kernel: "agy", state: "active" });
  } finally {
    await env.close();
  }
}, 20000);

it("checks executable paths and distinguishes slow probes from unknown login errors", async () => {
  const { applications, options, install, bin } = setup();
  const path = install(join(applications[0]!, "Antigravity.app/Contents/Resources/app/bin/agy"));
  expect(discovery.findTool("agy", {...options, bins:[]})).toBe(path);
  const command = install(join(bin,"agy"));
  expect(discovery.findTool("agy", options)).toBe(command);
  writeFileSync(command, "#!/bin/sh\nexec /bin/sleep 2\n");
  expect(await probeLogin("agy", command, 50)).toBe("timeout");
  writeFileSync(command, "#!/bin/sh\nexit 2\n");
  expect(await probeLogin("agy", command)).toBe("unknown");
});

it.each([
  ["pi", "--offline --no-extensions --no-approve --list-models", "provider  model  context\ngoogle    model  16K", "No models available. Use /login"],
  ["hermes", "status", "Model: demo\n  Providers: OpenAI", "Provider: OpenAI\n  Providers: none connected"],
  ["opencode", "auth list --format json", '[{"id":"provider"}]', "[]"],
])("uses %s provider readiness, not merely the status command exit code", async (kernel, args, yes, no) => {
  const { bin, install } = setup();
  const path = install(join(bin, kernel));
  for (const [output, expected] of [[yes, "authenticated"], [no, "unauthenticated"], ["unexpected", "unknown"]]) {
    writeFileSync(path, `#!/bin/sh
if [ "$*" = "auth check --provider google --json --no-refresh" ]; then echo '{"status":"ready"}'; exit 0; fi
[ "$*" = "${args}" ] || exit 2
echo '${output}'
`);
    expect(await probeLogin(kernel, path)).toBe(expected);
  }
});
it("supports OpenCode 1.x and does not infer Hermes login from a preferred provider", async () => {
  const { bin, install } = setup();
  const command = install(join(bin, "tool"));
  writeFileSync(command, '#!/bin/sh\n[ "$*" = "auth list" ] || exit 1\necho "0 credentials, 1 environment variable"\n');
  expect(await probeLogin("opencode", command)).toBe("authenticated");
  writeFileSync(command, '#!/bin/sh\necho "Provider: OpenRouter\nProviders: unknown"\n');
  expect(await probeLogin("hermes", command)).toBe("unknown");
});

it("does not treat a Pi model catalog with expired credentials as a login", async () => {
  const { bin, install } = setup();
  const command = install(join(bin, "pi"));
  writeFileSync(command, `#!/bin/sh
if [ "$1" = "auth" ]; then
  [ "$*" = "auth check --provider demo --json --no-refresh" ] || exit 2
  echo '{"status":"not_ready"}'; exit 1
fi
echo "provider  model
demo      example"
`);
  expect(await probeLogin("pi", command)).toBe("unauthenticated");
});
