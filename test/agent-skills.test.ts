import { afterEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as skills from "../src/agent-skills.js";
import type { ConnectedApps } from "../src/connected-apps.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const connections = [{ id: "google-gmail", kind: "google", settings: { product: "gmail" } }, { id: "coco-browser", kind: "browser" },
  { id: "work-feishu", kind: "feishu" }, { id: "drive", kind: "google", settings: { product: "drive" } }];

/** A local stand-in for the environment: the installer runs with node against temporary directories, without touching /tmp. */
function sandbox(relay: boolean) {
  const root = mkdtempSync(join(tmpdir(), "mau-skills-")); roots.push(root);
  const bin = join(root, "usr/local/bin"), client = join(root, "relay-cli.js");
  mkdirSync(bin, { recursive: true });
  if (relay) writeFileSync(client, "");
  let writes = 0;
  const official: string[][] = [];
  const files = {
    directory: root,
    writeFile: async () => { writes++; throw new Error("unexpected_write_file"); },
    exec: async (argv: string[]) => {
      // The start script's own installer, asked again for the groups this environment's connections cover.
      if (argv[0] === "sh") { official.push(argv.slice(4)); return { exitCode: 0, stdout: "installed\n" }; }
      expect(argv[0]).toBe("node"); expect(argv[1]).toBe("-e"); expect(argv[3]).toBe("--");
      const plan = JSON.parse(Buffer.from(argv.slice(4).join(""), "base64").toString("utf8"));
      // Mau writes no skill: its plan names commands and nothing else.
      expect(Object.keys(plan).sort()).toEqual(["always", "binDirectory", "clients", "commands", "known", "relayClient"]);
      const rewritten = Buffer.from(JSON.stringify({ ...plan, binDirectory: bin, relayClient: client }), "utf8").toString("base64");
      return new Promise<{ exitCode: number; stdout: string }>(resolve =>
        execFile(process.execPath, ["-e", argv[2]!, "--", rewritten], (error, stdout) => resolve({ exitCode: error ? 1 : 0, stdout })));
    },
    readFile: async () => new Uint8Array(),
  };
  return { root, bin, files, official, writes: () => writes };
}

it("installs the relay commands of an environment that has connections, the same for every kernel, and keeps the owner's own files", async () => {
  let assigned = [{ agentId: "agent", connections: ["google-gmail", "work-feishu"] }];
  const apps = { hasService: true, environmentAssignments: () => assigned, reader: () => { throw new Error("no catalog is read to install commands"); } } as unknown as ConnectedApps;
  const box = sandbox(true);
  writeFileSync(join(box.bin, "lark-cli"), "#!/bin/sh\necho the owner's own CLI\n");
  const manager = new skills.AgentSkills(apps, () => connections);
  const install = (m = manager) => m.install("agent", "owner", "binding", async () => box.files);
  expect(await install()).toMatchObject({ commands: ["gws", "lark-cli:kept-unmanaged", "agent-browser"], removed: [] });
  // The skills are the official ones, from the environment's own installer.
  expect(box.official).toEqual([["agent-browser", "gws", "lark"]]);
  const gws = readFileSync(join(box.bin, "gws"), "utf8");
  expect(gws).toContain(JSON.stringify(join(box.root, "relay-cli.js")));
  expect(statSync(join(box.bin, "gws")).mode & 0o777).toBe(0o755);
  expect(readFileSync(join(box.bin, "lark-cli"), "utf8")).toContain("owner's own CLI");
  expect(readFileSync(join(box.bin, "agent-browser"), "utf8")).toBe(skills.BROWSER_CLIENT);
  // An unchanged plan installs nothing again.
  expect(await install()).toBeUndefined();
  // Remove unneeded managed wrappers when assignments change.
  assigned = [];
  expect(await install()).toMatchObject({ removed: ["gws"] });
  expect(existsSync(join(box.bin, "gws"))).toBe(false);
  expect(readFileSync(join(box.bin, "lark-cli"), "utf8")).toContain("owner's own CLI");
  expect(box.writes()).toBe(0);
});

it("selects the union of a shared environment's assignments, reconciles changes in order, and repeats after restore", async () => {
  const box = sandbox(true), first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const assignments = new Map([["lead", ["work-feishu"]], ["backend", ["drive"]], ["elsewhere", ["google-gmail"]]]);
  const apps = { hasService: true, environmentAssignments: (holder: string) =>
    (holder === "lead" ? ["lead", "backend"] : [holder]).map(agentId => ({ agentId, connections: assignments.get(agentId) ?? [] })) } as unknown as ConnectedApps;
  const manager = new skills.AgentSkills(apps, () => connections);
  const running: string[][] = [];
  const files = { ...box.files, exec: async (argv: string[]) => {
    if (argv[0] === "sh") {
      running.push(argv.slice(4));
      if (running.length === 1) { first.resolve(); await release.promise; }
    }
    return box.files.exec(argv);
  } };
  const start = (revision = "created") => manager.install("lead", "owner", "shared", async () => files, revision);
  const firstRun = start();
  await first.promise;
  assignments.set("lead", []);
  assignments.set("backend", []);
  const next = start(), same = start();
  expect(running).toEqual([["agent-browser", "gws", "lark"]]);
  release.resolve();
  await Promise.all([firstRun, next, same]);
  expect(box.official).toEqual([["agent-browser", "gws", "lark"], ["agent-browser"]]);
  await start("restored");
  expect(box.official.at(-1)).toEqual(["agent-browser"]);
  expect(box.official).toHaveLength(3);
  const other = sandbox(true);
  await manager.install("elsewhere", "owner", "independent", async () => other.files);
  expect(other.official).toEqual([["agent-browser", "gws"]]);
});

it("installs just the local browser command in the default environment with no connector service", async () => {
  const apps = { reader: () => undefined, environmentAssignments: () => [] } as unknown as ConnectedApps;
  const box = sandbox(false);
  const manager = new skills.AgentSkills(apps);
  const first = await manager.install("agent", "owner", "binding", async () => box.files);
  expect(first).toMatchObject({ commands: ["agent-browser"] });
  expect(box.official).toEqual([["agent-browser"]]);
  const command = readFileSync(join(box.bin, "agent-browser"), "utf8");
  expect(command).toBe(skills.BROWSER_CLIENT);
  expect(await manager.install("agent", "owner", "binding", async () => box.files)).toBeUndefined();
});

it("retries missing bundles and failed installs, even when the assignment stays the same", async () => {
  const box = sandbox(true);
  const manager = new skills.AgentSkills({ hasService: true, environmentAssignments: () => [] } as unknown as ConnectedApps, () => []);
  let attempts = 0;
  const files = { ...box.files, exec: (argv: string[]) => {
    if (argv[0] === "sh") {
      attempts++;
      if (attempts === 1) return Promise.resolve({ exitCode: 0, stdout: "" });
      if (attempts === 2) return Promise.resolve({ exitCode: 1, stdout: "" });
    }
    return box.files.exec(argv);
  } };
  for (let run = 0; run < 4; run++) await manager.install("agent", "owner", "shared", async () => files);
  expect(attempts).toBe(3);
  expect(box.official).toEqual([["agent-browser"]]);
});

it("reapplies the previous selection after an interrupted reconciliation", async () => {
  const box = sandbox(true);
  let ids = ["work-feishu"], applied: string[][] = [];
  const manager = new skills.AgentSkills({ hasService: true,
    environmentAssignments: () => [{ agentId: "agent", connections: ids }] } as unknown as ConnectedApps, () => connections);
  const files = { ...box.files, exec: async (argv: string[]) => {
    if (argv[0] === "sh") {
      applied.push(argv.slice(4));
      if (applied.length === 2) return { exitCode: 1, stdout: "" };
    }
    return box.files.exec(argv);
  } };
  const start = () => manager.install("agent", "owner", "shared", async () => files);
  await start();
  ids = ["drive"]; await start();
  ids = ["work-feishu"]; await start();
  expect(applied).toEqual([["agent-browser", "lark"], ["agent-browser", "gws"], ["agent-browser", "lark"]]);
});

it("uses the external account directory or the employees' caller catalogs when the connector runs separately", async () => {
  const assigned = [{ agentId: "agent", connections: ["custom-id"] }];
  const reader = vi.fn(async () => [{ id: "custom-id", kind: "feishu" }, { id: "other", kind: "google" }]);
  const apps = { hasService: true, environmentAssignments: () => assigned, directory: reader } as unknown as ConnectedApps;
  const directory = vi.fn(async () => [{ id: "custom-id", kind: "google" }, { id: "other", kind: "feishu" }]);
  const managed = new skills.AgentSkills(apps, undefined, directory), box = sandbox(true);
  await managed.install("agent", "owner", "binding", async () => box.files);
  expect(directory).toHaveBeenCalledWith("owner");
  expect(box.official).toEqual([["agent-browser", "gws"]]);
  const caller = new skills.AgentSkills(apps);
  await caller.install("agent", "owner", "binding", async () => box.files);
  await caller.install("agent", "owner", "binding", async () => box.files);
  expect(reader).toHaveBeenCalledTimes(1);
  expect(box.official.at(-1)).toEqual(["agent-browser", "lark"]);
  assigned[0]!.connections = ["other"];
  await caller.install("agent", "owner", "binding", async () => box.files);
  expect(box.official.at(-1)).toEqual(["agent-browser", "gws"]);
});

it("leaves the relay commands out while the environment's Agent Host has no relay client, and installs them once it has", async () => {
  const apps = { hasService: true, environmentAssignments: () => [{ agentId: "agent", connections: ["google-gmail"] }] } as unknown as ConnectedApps;
  const box = sandbox(false), manager = new skills.AgentSkills(apps, () => connections);
  const install = () => manager.install("agent", "owner", "binding", async () => box.files);
  expect(await install()).toMatchObject({ commands: ["agent-browser"], relay: "relay_client_missing" });
  expect(existsSync(join(box.bin, "gws"))).toBe(false);
  writeFileSync(join(box.root, "relay-cli.js"), "");
  expect(await install()).toMatchObject({ commands: ["gws", "agent-browser"] });
  expect(await install()).toBeUndefined();
});

it("the browser client forwards the shell's arguments and directory, retries uploads on the write tool and prints saved files", async () => {
  const root = mkdtempSync(join(tmpdir(), "mau-browser-client-")); roots.push(root);
  const client = join(root, "agent-browser"); writeFileSync(client, skills.BROWSER_CLIENT, { mode: 0o755 });
  const received: any[] = [];
  const server = createServer((req, res) => {
    let body = ""; req.on("data", chunk => body += chunk); req.on("end", () => {
      const request = JSON.parse(body); received.push(request);
      const input = request.input, reply = (value: unknown) => res.end(JSON.stringify({ result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] } }));
      if (input.action === "tools") return reply({ status: "completed", tools: [{ name: "coco_browser__agent_browser_read" }, { name: "coco_browser__agent_browser_write" }, { name: "google_gmail__gws_read" }] });
      const [command] = input.arguments.args;
      if (input.name.endsWith("_read") && command === "upload") return reply({ status: "failed", error: "agent_browser_command_requires_write_tool" });
      if (command === "upload") return reply({ status: "completed", result: { exitCode: 0, output: "✓ Uploaded cv.pdf" } });
      if (command === "click") return reply({ status: "failed", error: "agent_browser_failed", detail: { exitCode: 1, output: "✗ Element not found: #x" } });
      return reply({ status: "completed", result: { exitCode: 0, output: "✓ Screenshot saved to page.png", files: [{ path: "/workspace/browser_downloads/1234abcd-page.png", name: "page.png" }] } });
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    const run = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>(done => {
      execFile(process.execPath, [client, ...args], { cwd: root, env: { PATH: process.env.PATH, NODE_PATH: join(process.cwd(), "web/node_modules"), HOME: root, AGENT_HOST_RELAY_URL: `http://127.0.0.1:${port}`, CODEX_THREAD_ID: "thread", CODEX_TOOL_CALL_ID: "call" } },
        (error, stdout, stderr) => done({ code: error ? (error as any).code ?? 1 : 0, stdout, stderr }));
    });
    expect(await run(["screenshot", "page.png"])).toEqual({ code: 0, stdout: "✓ Screenshot saved to page.png\nsaved: /workspace/browser_downloads/1234abcd-page.png\n", stderr: "" });
    expect(received[1]).toEqual({ threadId: "thread", callId: "call", tool: "connected_apps",
      input: { action: "call", name: "coco_browser__agent_browser_read", arguments: { args: ["screenshot", "page.png"], cwd: realpathSync(root) } } });
    received.length = 0;
    expect(await run(["upload", "@e3", "cv.pdf"])).toMatchObject({ code: 0, stdout: "✓ Uploaded cv.pdf\n" });
    expect(received.map(r => r.input.name)).toEqual([undefined, "coco_browser__agent_browser_read", "coco_browser__agent_browser_write"]);
    expect(await run(["click", "#x"])).toEqual({ code: 1, stdout: "", stderr: "✗ Element not found: #x\n" });
  } finally { server.close(); }
});

it("the browser client opens pages of the environment in the environment's own browser and everything else in the owner's", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "mau-browser-route-")); roots.push(root);
  const client = join(root, "agent-browser"); writeFileSync(client, skills.BROWSER_CLIENT, { mode: 0o755 });
  // A stand-in for the official CLI: records its arguments and session, and fails where asked to.
  const local = join(root, "local"), log = join(root, "local.log");
  writeFileSync(local, `#!/bin/sh\necho "$AGENT_BROWSER_SESSION $*" >> ${JSON.stringify(log)}\necho "local: $*"\n[ "$1" = click ] && exit 3\ncase "$*" in *fail*) exit 3;; esac\nexit 0\n`, { mode: 0o755 });
  const remote: string[][] = [];
  const server = createServer((req, res) => {
    let body = ""; req.on("data", chunk => body += chunk); req.on("end", () => {
      const input = JSON.parse(body).input, reply = (value: unknown) => res.end(JSON.stringify({ result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] } }));
      if (input.action === "tools") return reply({ status: "completed", tools: [{ name: "coco_browser__agent_browser_read" }] });
      if (input.arguments.args.includes("https://refused.example/")) return reply({ status: "failed", error: "browser_site_denied" });
      remote.push(input.arguments.args); reply({ status: "completed", result: { exitCode: 0, output: "remote: " + input.arguments.args.join(" ") } });
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    const exec = (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; stdout: string; stderr: string }>(done => {
      execFile(process.execPath, [client, ...args], { cwd: root, env: { PATH: process.env.PATH, NODE_PATH: join(process.cwd(), "web/node_modules"), HOME: root, ...env } },
        (error, stdout, stderr) => done({ code: error ? (error as any).code ?? 1 : 0, stdout, stderr }));
    });
    const run = async (args: string[], env: Record<string, string> = { CODEX_THREAD_ID: "thread-1", CODEX_TOOL_CALL_ID: "call" }) => {
      const { code, stdout } = await exec(args, { AGENT_HOST_RELAY_URL: `http://127.0.0.1:${port}`, MAU_LOCAL_BROWSER: local, ...env });
      return { code, stdout };
    };
    // Nothing opened yet: the owner's browser, as before.
    expect(await run(["snapshot", "-i"])).toEqual({ code: 0, stdout: "remote: snapshot -i\n" });
    // A page served here goes to the environment's browser with the same arguments, and the commands after it follow.
    expect(await run(["open", "http://localhost:3000/pricing"])).toEqual({ code: 0, stdout: "local: open http://localhost:3000/pricing\n" });
    expect(await run(["snapshot", "-i"])).toEqual({ code: 0, stdout: "local: snapshot -i\n" });
    expect(await run(["click", "@e2"])).toMatchObject({ code: 3 });
    for (const target of ["localhost:5173", "http://127.0.0.1:8080/", "http://[::1]:3000/", "http://app.localhost/", "http://0.0.0.0:3000/"])
      expect(await (await run(["--json", "open", target])).stdout, target).toBe(`local: --json open ${target}\n`);
    expect((await run(["tab", "new", "http://localhost:3000/b"])).stdout).toBe("local: tab new http://localhost:3000/b\n");
    // A page that did not open moves nothing: the commands after it stay with the page that is open.
    expect((await run(["open", "https://refused.example/"])).code).toBe(1);
    expect((await run(["snapshot"])).stdout).toBe("local: snapshot\n");
    expect((await run(["open", "https://example.com/"])).stdout).toBe("remote: open https://example.com/\n");
    expect((await run(["open", "http://localhost:9/fail"])).code).toBe(3);
    expect((await run(["snapshot"])).stdout).toBe("remote: snapshot\n");
    // Another site switches back, and so does closing the environment's browser.
    for (const target of ["https://example.com/", "example.com", "https://localhost.example.com/", "https://notlocalhost/", "https://127.example.test/", "http://10.0.0.5/", "file:///etc/passwd"]) {
      expect((await run(["open", "http://localhost:3000/"])).stdout).toContain("local:");
      expect((await run(["open", target])).stdout, target).toBe(`remote: open ${target}\n`);
      expect((await run(["snapshot"])).stdout).toBe("remote: snapshot\n");
    }
    expect((await run(["open", "http://localhost:3000/"])).stdout).toContain("local:");
    expect((await run(["close"])).stdout).toBe("local: close\n");
    expect((await run(["snapshot"])).stdout).toBe("remote: snapshot\n");
    expect(remote.at(-1)).toEqual(["snapshot"]);
    // Each Codex conversation has its own session there; a partner whose kernel does not relay shares one and needs no relay.
    expect(await run(["open", "http://localhost:3000/"], {})).toEqual({ code: 0, stdout: "local: open http://localhost:3000/\n" });
    expect(await run(["get", "title"], {})).toEqual({ code: 0, stdout: "local: get title\n" });
    expect((await run(["snapshot"])).stdout).toBe("remote: snapshot\n");
    const sessionNames = new Set(readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" ")[0]));
    expect(sessionNames.size).toBe(2);
    for (const name of sessionNames) expect(name).toMatch(/^mau-[a-f0-9]{32}$/);
    expect((await run(["--profile", "test-profile", "open", "http://localhost:3000/"])).stdout).toBe("local: --profile test-profile open http://localhost:3000/\n");
    expect((await run(["skills", "get", "core"], {})).stdout).toBe("local: skills get core\n");
    // The browser is installed in the background after an environment's first start.
    const early = await exec(["open", "http://localhost:3000/"], { MAU_LOCAL_BROWSER: join(root, "missing") });
    expect([early.code, early.stderr]).toEqual([75, expect.stringContaining("try again in a few minutes")]);
  } finally { server.close(); }
});

it("installs only the local browser in an unassigned shared sandbox and caches it per binding", async () => {
  const box = sandbox(true);
  const apps = { hasService: true, environmentAssignments: () => [], reader: () => { throw new Error("no assignment needed for command installation"); } } as unknown as ConnectedApps;
  const manager = new skills.AgentSkills(apps, () => []);
  expect(await manager.install("lead", "binding-owner", "shared", async () => box.files)).toMatchObject({
    commands: ["agent-browser"],
  });
  expect(await manager.install("employee", "binding-owner", "shared", async () => box.files)).toBeUndefined();
});

it("installs and updates all assigned commands when the official installer exits unsuccessfully", async () => {
  const box = sandbox(true);
  const accounts = [...connections, { id: "inbox", kind: "mail" }];
  const apps = { hasService: true, environmentAssignments: () => [{ agentId: "agent", connections: accounts.map(a => a.id) }] } as unknown as ConnectedApps;
  const manager = new skills.AgentSkills(apps, () => accounts);
  const files = { ...box.files, exec: async (argv: string[]) =>
    argv[0] === "sh" ? { exitCode: 1, stdout: "" } : box.files.exec(argv) };
  const commands = ["gws", "lark-cli", "agent-browser", "mau-mail"];
  const scripts = () => commands.map(command => readFileSync(join(box.bin, command), "utf8"));
  const install = (revision: string) => manager.install("agent", "owner", "shared", async () => files, revision);
  await expect(install("one")).resolves.toMatchObject({ commands });
  const first = scripts();
  for (const command of commands) writeFileSync(join(box.bin, command), readFileSync(join(box.bin, command), "utf8") + "\n// obsolete\n");
  await expect(install("two")).resolves.toMatchObject({ commands });
  expect(scripts()).toEqual(first);
});
