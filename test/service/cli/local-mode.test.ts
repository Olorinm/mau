import { cleanup, repository, temporary, localCheckout, freePort } from "../../fixtures/local-checkout.js";
import { expect, it } from "vitest";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMau } from "../../../src/app.js";
import { localLogin } from "../../../src/local-login.js";
import { connectSshTunnel } from "../../../src/ssh-transport.js";

const token = "local-owner-token-of-the-test-0123456789abc", config = { serverName: "localhost", publicUrl: "http://127.0.0.1:8790/_agent-router/v1", stateDir: "unused" };
const profile = { id: "codex", label: "Codex", owners: ["@owner:localhost"], provider: "local", template: "node24", kernel: "codex", runtimeId: "personal", hostConfigFile: "host.json" };

/** A directory with a token file and the options of a Mau without an edge identity. */
function localFiles(options: Record<string, unknown> = {}) {
  const directory = temporary(), tokenFile = join(directory, "token"), optionsFile = join(directory, "mau.json");
  writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
  writeFileSync(optionsFile, JSON.stringify({ environments: { configFile: "providers.json", profiles: [profile] }, ...options }));
  writeFileSync(join(directory, "host.json"), JSON.stringify({ stateDirectory: "state", runtimes: [{ id: "personal", kernel: "codex", cwd: "/home/user/workspace" }] }));
  return { directory, tokenFile, optionsFile };
}

it("local login needs a loopback address, no edge identity and a private token file, and accepts exactly its token", async () => {
  const f = localFiles(), edgeIdentity = { provider: "cloudflare-access", teamDomain: "https://example-team.cloudflareaccess.com", audiences: ["aud"] };
  for (const host of ["0.0.0.0", "::", "localhost", "192.0.2.1", ""])
    expect(() => localLogin(f.tokenFile, host, config, f.optionsFile), host).toThrow("local_mode_requires_loopback");
  expect(() => localLogin(f.tokenFile, "127.0.0.1", { ...config, edgeIdentity } as Parameters<typeof localLogin>[2], f.optionsFile)).toThrow("local_mode_excludes_edge_identity");
  expect(() => localLogin(f.tokenFile, "127.0.0.1", config, localFiles({ edgeIdentity }).optionsFile)).toThrow("local_mode_excludes_edge_identity");
  chmodSync(f.tokenFile, 0o644);
  expect(() => localLogin(f.tokenFile, "127.0.0.1", config, f.optionsFile)).toThrow("local_token_file_not_private");
  chmodSync(f.tokenFile, 0o600);
  writeFileSync(f.tokenFile, "short\n");
  expect(() => localLogin(f.tokenFile, "127.0.0.1", config, f.optionsFile)).toThrow("local_token_invalid");
  writeFileSync(f.tokenFile, token + "\n");
  for (const host of ["127.0.0.1", "::1"]) {
    const authenticate = localLogin(f.tokenFile, host, config, f.optionsFile);
    expect(await authenticate(token)).toBe("@owner:localhost");
    for (const wrong of ["", token + "x", token.slice(0, -1), token.toUpperCase()]) await expect(authenticate(wrong)).rejects.toThrow("account_session_invalid");
  }
});

it("refuses to start without an edge identity unless the process supplies its own owner login", () => {
  const f = localFiles();
  expect(() => createMau({ ...config, stateDir: join(f.directory, "state") }, f.optionsFile)).toThrow("edge_identity_required");
  expect(() => createMau({ ...config, stateDir: join(f.directory, "state") }, f.optionsFile, { router: {} })).toThrow("edge_identity_required");
});

it("serves a local Mau to the bearer of the token only: product routes, Router's routes, the event socket and the SSH upgrade", async () => {
  const f = localFiles();
  const mau = createMau({ ...config, stateDir: join(f.directory, "state") }, f.optionsFile, { router: { authenticate: localLogin(f.tokenFile, "127.0.0.1", config, f.optionsFile) },
    environments: async () => ({ provider: () => { throw new Error("no_environment_in_this_test"); } }) });
  const server = mau.app.listen(0, "127.0.0.1");
  mau.attach(server);
  await once(server, "listening");
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await mau.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`, bearer = { authorization: "Bearer " + token };
  const call = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
    const response = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...headers } });
    return { status: response.status, headers: response.headers, data: await response.json().catch(() => undefined) as any };
  };
  expect((await call("/_mau/v1/info")).data).toEqual({ login: "local" });
  expect(await call("/_mau/v1/account", bearer)).toMatchObject({ status: 200, data: { owner: "@owner:localhost", via: "bearer" } });
  expect((await call("/_mau/v1/options", bearer)).data).toEqual({ environments: [{ id: "codex", label: "Codex", kernel: "codex", kernels: ["codex"], permissionModes: { codex: ["ask", "auto", "bypass"] } }] });
  expect((await call("/_agent-router/v1/web/me", bearer)).data).toMatchObject({ ownerId: "@owner:localhost", auth: { via: "bearer" } });
  // Nothing a browser sends on its own signs in: no cookie, no Access header, no token in the address.
  for (const headers of [{}, { authorization: "Bearer " + token + "x" }, { cookie: `CF_Authorization=${token}; mau=${token}` }, { "cf-access-jwt-assertion": token },
    { "cf-access-token": token }, { "cf-access-authenticated-user-email": "owner@example.com" }]) {
    for (const path of ["/_mau/v1/account", "/_mau/v1/agents", "/_agent-router/v1/agents", "/_agent-router/v1/web/me", `/_mau/v1/account?token=${token}`])
      expect((await call(path, headers)).status, path).toBe(401);
    expect((await call("/_mau/v1/agents", headers, { method: "POST", body: JSON.stringify({ name: "helper", profileId: "codex" }) })).status).toBe(401);
  }
  // A page of another origin cannot send the bearer header: its preflight is answered without any CORS permission.
  const preflight = await call("/_mau/v1/agents", { origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" }, { method: "OPTIONS" });
  expect(preflight.status).toBe(401);
  expect([...preflight.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
  expect([...(await call("/_mau/v1/account", { ...bearer, origin: "https://evil.example" })).headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
  // The event socket opens with a single-use ticket, which only the bearer gets.
  expect((await call("/_agent-router/v1/web/socket-tickets", {}, { method: "POST", body: "{}" })).status).toBe(401);
  const { ticket } = (await call("/_agent-router/v1/web/socket-tickets", bearer, { method: "POST", body: "{}" })).data;
  const open = (query: string) => new Promise<boolean>((resolve) => {
    const socket = new WebSocket(`${base.replace("http", "ws")}/_agent-router/v1/web/socket${query}`);
    socket.addEventListener("open", () => { socket.close(); resolve(true); });
    socket.addEventListener("error", () => resolve(false));
  });
  expect(await open("")).toBe(false);
  expect(await open(`?ticket=${token}`)).toBe(false);
  expect(await open(`?ticket=${ticket}`)).toBe(true);
  expect(await open(`?ticket=${ticket}`)).toBe(false);
  // The SSH upgrade takes the same bearer: without it 401, with it the request fails on the unknown partner instead.
  const ssh = new URL(`${base}/_mau/v1/agents/00000000-0000-4000-8000-000000000000/ssh/${"a".repeat(64)}`);
  await expect(connectSshTunnel(ssh, {})).rejects.toThrow("account_session_invalid");
  await expect(connectSshTunnel(ssh, { Authorization: "Bearer " + token })).rejects.toThrow("ssh_connection_rejected");
});

it("accepts all kernels of the pinned Host as native managed partners and as shared runtimes", async () => {
  const { kernels } = await import("@olorinm/agent-host/capabilities");
  const { nativeConfig } = await import("../../../src/cli/native-config.js");
  const { environmentOptionsSchema } = await import("../../../src/environments.js");
  const workspace = temporary(), file = join(workspace, "host.json");
  writeFileSync(file, JSON.stringify({ runtimes: kernels.map(kernel => ({ id: kernel, kernel, cwd: ".",
    ...(kernel === "openclaw" ? { gatewayUrl: "ws://127.0.0.1:18789" } : {}) })) }));
  const { mau, files: written } = await nativeConfig(new Map(), "@owner:localhost", undefined, file);
  expect(written.map(([name]) => name)).toEqual(["native-host.json", "providers.json"]);
  const options = environmentOptionsSchema.parse(mau.environments);
  expect(options.profiles.map(p => p.kernel)).toEqual(kernels);
  expect(options.profiles.every(profile => profile.idlePauseSeconds === undefined)).toBe(true);
  for (const profile of options.profiles)
    expect(profile.otherKernels.map(p => p.kernel)).toEqual(kernels.filter(k => k !== profile.kernel));
});

it("offers a kernel installed after the first native start, and keeps the profiles and what the owner changed in them", async () => {
  const { nativeConfig } = await import("../../../src/cli/native-config.js");
  const bin = temporary(), files = new Map<string, Buffer>();
  const install = (kernel: string) => writeFileSync(join(bin, kernel), "#!/bin/sh\n", { mode: 0o755 });
  const start = async (workspace?: string) => {
    // Host decides what this machine can run, so the stubbed commands have to be the ones it sees.
    const saved = process.env.PATH, home = process.env.HOME;
    process.env.HOME = bin;
    process.env.PATH = bin;
    try {
      const { mau, files: written } = await nativeConfig(files, "@owner:localhost", workspace);
      files.set("mau.json", Buffer.from(JSON.stringify(mau)));
      for (const [key, bytes] of written) files.set(key, bytes);
    } finally {
      process.env.PATH = saved;
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
    }
    return JSON.parse(files.get("mau.json")!.toString()).environments.profiles as Array<{ id: string; label: string; otherKernels: Array<{ kernel: string }> }>;
  };
  install("codex"); install("agy");
  // Reserve local CLI slots so existing profiles can pick up new installations without restarting.
  expect((await start()).map(p => p.id)).toEqual(["codex", "claude", "pi", "agy", "hermes", "opencode"]);
  // Only the profile for which the owner opted in should pause when idle.
  const saved = JSON.parse(files.get("mau.json")!.toString());
  saved.environments.profiles[0].label = "Desk";
  saved.environments.profiles[0].idlePauseSeconds = 1800;
  files.set("mau.json", Buffer.from(JSON.stringify(saved)));
  install("kimi"); rmSync(join(bin, "agy"));
  const profiles = await start();
  expect(profiles[0]).toMatchObject({ idlePauseSeconds: 1800 });
  for (const other of profiles.slice(1)) expect(other).not.toHaveProperty("idlePauseSeconds");
  expect(profiles.map(p => [p.id, p.label])).toEqual([["codex", "Desk"], ["claude", "claude"], ["pi", "pi"], ["agy", "agy"], ["hermes", "hermes"], ["opencode", "opencode"], ["kimi", "kimi"]]);
  expect(profiles[0]!.otherKernels.map(other => other.kernel)).toEqual(["claude", "pi", "agy", "hermes", "opencode", "kimi"]);
  // A kernel installed after --workspace chose a project works in that project too.
  const project = temporary();
  await start(project);
  install("opencode");
  await start();
  expect(JSON.parse(files.get("native-host.json")!.toString()).runtimes.map((runtime: { id: string; cwd: string }) => [runtime.id, runtime.cwd]))
    .toEqual(["codex", "claude", "pi", "agy", "hermes", "opencode", "kimi"].map(id => [id, realpathSync(project)]));
  expect(JSON.parse(files.get("providers.json")!.toString()).providers).toMatchObject([{ id: "native", kind: "native", root: "native-environments" }]);
});

it("keeps explicit AGY launch choices while optimizing managed macOS profiles", async () => {
  const { nativeConfig } = await import("../../../src/cli/native-config.js");
  const cwd = temporary(), file = join(cwd, "host.json");
  const data = Buffer.from(JSON.stringify({ runtimes: [
    { id: "agy", kernel: "agy", cwd },
    { id: "custom", kernel: "agy", cwd, args: ["acp", "--process-per-session"] },
    { id: "fallback", kernel: "agy", cwd, agyProcessMode: "per-session", agyToolTransport: "stdio" },
  ] }));
  writeFileSync(file, data);
  const read = async (explicit?: string) => {
    const { files } = await nativeConfig(new Map([["native-host.json", data]]), "@owner:localhost", undefined, explicit);
    return JSON.parse(files.find(([name]) => name === "native-host.json")![1].toString()).runtimes;
  };
  const [managed, custom, fallback] = await read();
  if (process.platform === "darwin") expect(managed).toMatchObject({ agyProcessMode: "single", agyToolTransport: "auto" });
  else expect(managed).not.toHaveProperty("agyProcessMode");
  expect(custom).not.toHaveProperty("agyToolTransport");
  expect(fallback).toMatchObject({ agyProcessMode: "per-session", agyToolTransport: "stdio" });
  expect((await read(file))[0]).not.toHaveProperty("agyProcessMode");
});

it("runs a native environment's Host only after its private files are in place, and keeps it addressed across pause and resume", async () => {
  const { createHash } = await import("node:crypto");
  const { loadConfiguration } = await import("@olorinm/agent-environment");
  const { nativeConfig } = await import("../../../src/cli/native-config.js");
  const root = temporary(), workspace = join(root, "project"), hostFile = join(root, "template.json");
  const hostToken = "native-host-token-of-the-test-0123456789";
  mkdirSync(workspace);
  writeFileSync(hostFile, JSON.stringify({ runtimes: [{ id: "desk", kernel: "codex", cwd: ".",
    command: process.execPath, args: [join(repository, ".packages/host-codex-server.mjs")] }] }));
  const { files: written } = await nativeConfig(new Map(), "@owner:localhost", workspace, hostFile);
  for (const [name, bytes] of written) writeFileSync(join(root, name), bytes);
  const provider = (await loadConfiguration(join(root, "providers.json"))).provider("native");
  const { id } = await provider.create({ template: "native" });
  cleanup.push(() => provider.destroy(id));
  const { directory } = await provider.info(id);
  expect(directory).toBeTruthy();
  const health = async () => {
    try {
      const { url } = await provider.httpEndpoint(id, 37420);
      return await fetch(url + "/v1/health", { headers: { authorization: "Bearer " + hostToken } })
        .then(response => response.status, () => 0);
    } catch { return 0; }
  };
  // The Host waits for its configuration: the workload runs, but nothing listens until the files are written.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(await health()).toBe(0);
  const config = JSON.stringify({ stateDirectory: "host-state", runtimes: [{ id: "desk", kernel: "codex", cwd: workspace,
    command: process.execPath, args: [join(repository, ".packages/host-codex-server.mjs")] }] });
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  await provider.writeFile(id, join(directory!, "host.json"), config);
  await provider.writeFile(id, join(directory!, "token"), hostToken);
  await provider.writeFile(id, join(directory!, "ready.json"),
    JSON.stringify({ version: 1, configSha256: sha(config), tokenSha256: sha(hostToken) }));
  await expect.poll(health, { timeout: 30_000 }).toBe(200);
  await provider.pause(id);
  expect((await provider.info(id)).state).toBe("paused");
  expect(await health()).toBe(0);
  expect((await provider.resume(id)).state).toBe("running");
  await expect.poll(health, { timeout: 30_000 }).toBe(200);
}, 120_000);

it("loads old native directories once, preserving ask, auto and bypass independently of runtime IDs", async () => {
  const { EnvironmentManager, environmentOptionsSchema } = await import("../../../src/environments.js");
  const { DurableStore } = await import("../../../src/store.js");
  const root = temporary(), options = environmentOptionsSchema.parse({ execution: "native", configFile: "providers.json",
    profiles: [{ ...profile, provider: "native" }] });
  const state = new DurableStore(join(root, "environments.sqlite"), config.serverName);
  const modes = ["ask", "auto", "bypass"];
  for (const id of modes) {
    state.set("environments", id, { agentId: id, operationId: id, phase: "ready", profileId: profile.id });
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, "channels.json"), JSON.stringify({ agents: [{ id, connections: [], host: { binding: id, runtimeId: "personal--" + id } }] }));
  }
  state.close();
  const read = ({ id }: { id: string }) => JSON.parse(readFileSync(join(root, id, "channels.json"), "utf8")).agents[0];
  for (let restart = 0; restart < 2; restart++) {
    const manager = new EnvironmentManager({ configuration: read, agentDirectory: (id: string) => join(root, id) } as never,
      { config, agent: (id: string) => ({ id }) } as never, options, root, root);
    try {
      for (const id of modes) {
        expect(read({ id })).toEqual({ id, connections: [], host: { binding: id, runtimeId: "personal" } });
        expect(manager.permissionMode(id)).toBe(id);
      }
    } finally { await manager.close(); }
  }
});

it("synchronizes existing native Hosts before provider access without replacing workspace or permission data", async () => {
  const { createHash } = await import("node:crypto");
  const { EnvironmentManager, environmentOptionsSchema } = await import("../../../src/environments.js");
  const root = temporary(), master = join(root, "native-host.json");
  const runtime = { id: "local-agy", kernel: "agy", cwd: ".", command: "new", env: { A: "new" },
    agyProcessMode: "single", agyToolTransport: "auto" };
  const save = () => writeFileSync(master, JSON.stringify({ stateDirectory: ".agent-host", interactionTimeoutMs: 600000,
    runtimes: [runtime, { id: "pi", kernel: "pi", cwd: "." }] }));
  save();
  const options = environmentOptionsSchema.parse({ execution: "native", configFile: "providers.json",
    profiles: [{ ...profile, provider: "native", runtimeId: runtime.id, kernel: "agy", hostConfigFile: master,
      otherKernels: [{kernel:"pi", runtimeId:"pi"}] }] });
  const start = async () => {
    const manager = new EnvironmentManager({} as never, { config } as never, options, root, root,
      async () => { throw new Error("provider access during startup"); });
    await manager.close();
  };
  const dirs = ["one", "two"].map(name => join(root, "native-environments", name, "files"));
  const sha = (text:string) => createHash("sha256").update(text).digest("hex");
  for (const dir of dirs) {
    mkdirSync(dir, { recursive:true });
    writeFileSync(join(dir, "token"), "token-" + dir);
    writeFileSync(join(dir, "ready.json"), "{}");
    writeFileSync(join(dir, "host.json"), JSON.stringify({ stateDirectory: "host-state", workspaceFiles: true,
      runtimes: [{ id: runtime.id, kernel: "agy", cwd: dir, command: "old", env: { A:"old", B:"private" },
        permissionModes: ["ask"], allowedSettings: { effort: { values:["high"] } } },
        { id: "custom", kernel: "agy", cwd: dir, command: "custom" }] }));
  }
  symlinkSync(root, join(root, "native-environments", "link"));
  await start();
  const read = (dir:string) => JSON.parse(readFileSync(join(dir,"host.json"),"utf8"));
  for (const dir of dirs) {
    const content = readFileSync(join(dir, "host.json"), "utf8");
    expect(read(dir)).not.toHaveProperty("interactionTimeoutMs");
    expect(read(dir).relayCommands).toEqual([{ name:"mau-mail", client:expect.stringMatching(/connector-cli\.cjs$/) }]);
    expect(read(dir).sessionRelayTools).toContain("connected_apps");
    expect(read(dir)).toMatchObject({ stateDirectory:"host-state", workspaceFiles:true,
      runtimes: [{ ...runtime, cwd: dir, env:{ A:"new", B:"private" }, permissionModes:["ask"],
        allowedSettings:{ effort:{ values:["high"] } } }, {id:"custom", command:"custom"}, {id:"pi", cwd:dir}] });
    expect(read(dir).runtimes[1]).not.toHaveProperty("agyProcessMode");
    expect(JSON.parse(readFileSync(join(dir,"ready.json"),"utf8"))).toEqual({
      version:1, configSha256:sha(content), tokenSha256:sha("token-" + dir) });
  }
  const stamps = () => dirs.flatMap(dir => ["host.json","ready.json"].map(file => statSync(join(dir,file)).ino));
  const before = stamps();
  await start();
  expect(stamps()).toEqual(before);
  runtime.agyProcessMode = "per-session";
  runtime.agyToolTransport = "stdio";
  save();
  await start();
  for (const dir of dirs) expect(read(dir).runtimes[0]).toMatchObject({ ...runtime, cwd:dir });
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")("hands a live native run to a new Mau process, rotates only after drain and stops the adopted Host", async () => {
  const c = localCheckout(true), port = await freePort(), workspace = join(c.root, "project"), cfg = join(c.root, "host.json");
  mkdirSync(workspace);
  const template = { workspaceFiles: true, runtimes: [{ id: "desk", kernel: "codex", cwd: workspace,
    command: process.execPath, args: [join(repository, ".packages/host-codex-server.mjs")] }] };
  writeFileSync(cfg, JSON.stringify(template));
  const service = await c.start(["--mode", "native", "--port", port, "--host-config", cfg], { MAU_MANAGED_START: "1" });
  const dir = service.ready.dir;
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const supervisor = () => read("service.json").pid;
  const headers = { authorization: "Bearer " + readFileSync(join(dir, "token"), "utf8").trim(), "content-type": "application/json" };
  const api = async (path: string, body?: unknown) => {
    const res = await fetch(service.ready.url + path, { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    expect(res.status).toBeLessThan(300);
    return res.json();
  };
  const alive = (pid: number) => {
    try { process.kill(pid, 0); } catch { return false; }
    if (process.platform === "linux") {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") return false;
      } catch { return false; }
    }
    return true;
  };
  const wait = { timeout: 15_000 };
  const restart = async () => {
    const pid = supervisor();
    expect((await api("/_mau/v1/local/restart", { pid, fromHost: false })).status).toBe("restarting");
    await expect.poll(supervisor, wait).not.toBe(pid);
    await expect.poll(async () => (await api("/_mau/v1/account")).owner, wait).toBe("@owner:localhost");
  };
  try {
    const created = await c.run(["partner", "create", "desk", "--profile", "desk"]);
    expect(created.json?.environment?.state).toBe("ready");
    const { globSync } = await import("node:fs");
    const [file] = globSync("config/native-environments/*/workload.json", { cwd: dir });
    const first = read(file!);
    expect(first).toMatchObject({ pid: expect.any(Number), configHash: expect.any(String), version: expect.any(String) });
    const sent = await c.run(["chat", "send", "desk", "relay-command", "--no-wait"]);
    const chat = "/_agent-router/v1/web/chats/" + encodeURIComponent(sent.json.chatId);
    const events = async () => (await api(chat + "/events?limit=100")).events;
    const turn = async () => (await events()).find((event: any) => event.kind === "turn" && event.state === "running");
    await expect.poll(turn, wait).toBeTruthy();
    const path = chat + "/turns/" + (await turn()).turnId;
    const [run] = (await api(path)).runs;
    const detail = "/_agent-router/v1/agents/" + created.json.agent.id + "/communication/runs/" + run.claimId;
    const progress = async () => JSON.stringify((await api(detail + "/events?after=0&limit=100")).events);
    await expect.poll(progress, wait).toContain("exec-relay");
    const status = "/_agent-router/v1/agents/" + created.json.agent.id + "/communication";
    const instanceId = (await api(status)).host.instanceId;
    expect(instanceId).toBeTruthy();
    const sessionId = (await api(detail)).sessionId;
    expect(sessionId).toBeTruthy();
    // Stage a native configuration change while the old process is still serving the run.
    const master = join(dir, "config/native-host.json");
    writeFileSync(master, JSON.stringify({ ...JSON.parse(readFileSync(master, "utf8")), workspaceFiles: false }));
    await restart();
    expect(read(file!).pid).toBe(first.pid);
    expect(alive(first.pid)).toBe(true);
    expect((await api(path)).runs).toMatchObject([{ claimId: run.claimId, runId: run.runId, phase: "running" }]);
    expect((await api(status)).host.instanceId).toBe(instanceId);
    expect((await api(detail)).sessionId).toBe(sessionId);
    expect(await progress()).toContain("exec-relay");
    writeFileSync(join(workspace, "relay-done"), "release");
    await expect.poll(async () => (await api(path)).state, wait).toBe("completed");
    expect((await events()).filter((e: any) => e.role === "assistant" && e.text === "relayed")).toHaveLength(1);
    await expect.poll(() => alive(first.pid), wait).toBe(false);
    await expect.poll(() => existsSync(join(dir, file!)) && read(file!).pid !== first.pid, wait).toBe(true);
    const next = read(file!);
    await expect.poll(async () => (await c.run(["partner", "check", "desk"])).code, wait).toBe(0);
    await restart();
    expect(read(file!).pid).toBe(next.pid);
    expect((await c.run(["stop"])).code).toBe(0);
    await expect.poll(() => alive(next.pid), wait).toBe(false);
    // A coordinator can exit after releasing a Host but before the new service has taken it over.
    const { loadConfiguration } = await import("@olorinm/agent-environment");
    const provider = (await loadConfiguration(join(dir, "config/providers.json"))).provider("native");
    const [stored] = await provider.list();
    await provider.httpEndpoint(stored!.id, 37420);
    const orphan = read(file!).pid;
    await provider.closeWorkloads!("restart");
    expect(alive(orphan)).toBe(true);
    expect((await c.run(["stop"])).code).toBe(0);
    await expect.poll(() => alive(orphan), wait).toBe(false);
  } finally {
    writeFileSync(join(workspace, "relay-done"), "release");
    const pid = supervisor();
    if (alive(pid)) process.kill(pid, "SIGTERM");
    await expect.poll(() => alive(pid), wait).toBe(false);
    const { loadConfiguration } = await import("@olorinm/agent-environment");
    await (await loadConfiguration(join(dir, "config/providers.json"))).provider("native").closeWorkloads?.("stop");
  }
}, 90_000);
