// Local managed partners use the same authenticated Host protocol as a sandbox.
// The environment owns its Host state. Workspaces and login files belong to the user.
import { execFile } from "node:child_process";
import { constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { RouterError } from "@agent-router/server";
import { configSchema, createConfiguredRuntimes, startAgentHostServer } from "@olorinm/agent-host/server";
import type { CreateEnvironment, EnvironmentInfo, ExecOptions } from "@olorinm/agent-environment";
import type { EnvironmentProvider } from "./environments.js";
import { privateFile } from "./files.js";

type Host = Awaited<ReturnType<typeof startAgentHostServer>>;
interface RecordFile {
  template: string;
  metadata: Record<string, string>;
  env?: Record<string, string>;
  paused: boolean;
  host?: { config: string; token: string };
}
const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const error = (code: string) => new RouterError(code, 409);

export class NativeEnvironments implements EnvironmentProvider {
  readonly native = this;
  private hosts = new Map<string, Promise<Host>>();
  private closed = false;
  constructor(private root: string) {}
  provider(id: string) {
    if (id !== "native") throw error("unknown_native_provider");
    return this;
  }
  private directory(id: string) {
    if (!uuid.test(id)) throw error("invalid_native_environment");
    return join(this.root, "environments", id);
  }
  private load(id: string): RecordFile {
    return JSON.parse(readFileSync(join(this.directory(id), "environment.json"), "utf8"));
  }
  private save(id: string, record: RecordFile) {
    privateFile(join(this.directory(id), "environment.json"), record);
  }
  async create(request: CreateEnvironment) {
    const id = request.metadata?.["mau-operation"];
    if (!id || !uuid.test(id)) throw error("invalid_native_operation");
    if (!existsSync(join(this.directory(id), "environment.json")))
      this.save(id, { template: request.template, metadata: request.metadata ?? {}, paused: false, ...(request.env ? { env: request.env } : {}) });
    return { provider: "native", id };
  }
  async info(id: string): Promise<EnvironmentInfo> {
    const ref = { provider: "native", id };
    if (!existsSync(join(this.directory(id), "environment.json"))) return { ...ref, state: "missing", metadata: {} };
    const record = this.load(id);
    return { ...ref, state: record.paused ? "paused" : "running", template: record.template, metadata: record.metadata };
  }
  async list(metadata: Record<string, string> = {}) {
    const root = join(this.root, "environments");
    const rows = await Promise.all((existsSync(root) ? readdirSync(root) : []).filter(id => uuid.test(id)).map(id => this.info(id)));
    return rows.filter(row => row.state !== "missing" && Object.entries(metadata).every(([k, v]) => row.metadata[k] === v));
  }
  async resume(id: string) {
    this.save(id, { ...this.load(id), paused: false });
    return this.info(id);
  }
  private async stopHost(id: string) {
    const pending = this.hosts.get(id);
    if (pending) {
      await (await pending).close();
      this.hosts.delete(id);
    }
  }
  async pause(id: string) {
    this.save(id, { ...this.load(id), paused: true });
    await this.stopHost(id);
  }
  async destroy(id: string) {
    if ((await this.info(id)).state === "missing") return;
    await this.pause(id);
    rmSync(this.directory(id), { recursive: true, force: true });
  }
  async setTimeout(_id: string, _seconds: number) { /* The user's machine has no provider lease. */ }
  async close() {
    this.closed = true;
    await Promise.all([...this.hosts.keys()].map(id => this.stopHost(id)));
  }
  configured(id: string, config: string, token: string) {
    const host = this.load(id).host;
    return host?.config === config && host.token === token;
  }
  configure(id: string, config: string, token: string) {
    configSchema.parse(JSON.parse(config));
    this.save(id, { ...this.load(id), host: { config, token } });
  }
  private workspacePath(id: string, cwd: string) {
    if (cwd === ".") {
      const workspace = join(this.root, "workspaces", id);
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      return workspace;
    }
    if (resolve(cwd) !== cwd || !statSync(cwd).isDirectory()) throw error("invalid_native_workspace");
    const path = realpathSync(cwd);
    const privateRoot = realpathSync(join(this.root, "environments"));
    if (path === privateRoot || path.startsWith(privateRoot + sep)) throw error("invalid_native_workspace");
    return path;
  }
  workspace(id: string, cwd: string) {
    const stageDirectory = join(this.directory(id), "staging");
    mkdirSync(stageDirectory, { recursive: true, mode: 0o700 });
    return { directory: this.workspacePath(id, cwd), stageDirectory };
  }
  private async start(id: string, record: RecordFile) {
    if (!record.host) throw error("native_host_not_configured");
    const cfg = configSchema.parse(JSON.parse(record.host.config));
    cfg.stateDirectory = join(this.directory(id), "host-state");
    for (const runtime of cfg.runtimes) {
      runtime.cwd = this.workspacePath(id, runtime.cwd);
      if (record.env) runtime.env = { ...record.env, ...runtime.env };
    }
    const runtimes = createConfiguredRuntimes(cfg, join(this.directory(id), "host.json"));
    return startAgentHostServer({ runtimes, stateDirectory: cfg.stateDirectory, workspaceFiles: cfg.workspaceFiles,
      interactionTimeoutMs: cfg.interactionTimeoutMs, ...(cfg.sessionRelayTools ? { sessionRelayTools: cfg.sessionRelayTools } : {}), host: "127.0.0.1", port: 0, token: record.host.token });
  }
  async httpEndpoint(id: string, port: number) {
    const record = this.load(id);
    if (this.closed || record.paused || port !== 37420) throw error("native_host_unavailable");
    let pending = this.hosts.get(id);
    if (!pending) {
      pending = this.start(id, record).catch(cause => { this.hosts.delete(id); throw cause; });
      this.hosts.set(id, pending);
    }
    return { url: (await pending).url, headers: {} };
  }
  // Only Mau's private staging files cross this interface. The relay's Node helpers
  // validate actual workspace reads/writes, including paths relative to the working directory.
  private stagePath(id: string, path: string) {
    const stage = realpathSync(join(this.directory(id), "staging"));
    const dir = realpathSync(dirname(path));
    if (dirname(dir) !== stage || !basename(dir).startsWith("mau-relay-") || basename(path) !== "download") throw error("invalid_native_staging_path");
    return join(dir, "download");
  }
  async readFile(id: string, path: string) {
    const file = await open(this.stagePath(id, path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return await file.readFile(); } finally { await file.close(); }
  }
  async writeFile(id: string, path: string, data: string | Uint8Array) {
    const file = await open(this.stagePath(id, path), constants.O_WRONLY | constants.O_NOFOLLOW);
    try { await file.writeFile(data); } finally { await file.close(); }
  }
  async *exec(id: string, argv: string[], options: ExecOptions = {}) {
    if (this.load(id).paused || argv[0] !== "node" || argv[1] !== "-e") throw error("native_helper_unavailable");
    try {
      const result = await run(process.execPath, argv.slice(1), { cwd: this.directory(id), signal: options.signal,
        timeout: (options.timeoutSeconds ?? 30) * 1000, maxBuffer: 16 * 1024 * 1024 });
      options.onExit?.({ exitCode: 0 });
      yield { stream: "stdout" as const, text: result.stdout };
    } catch (cause) {
      const e = cause as { code?: number; stderr?: string };
      options.onExit?.({ exitCode: typeof e.code === "number" ? e.code : null });
      yield { stream: "stderr" as const, text: e.stderr ?? "" };
    }
  }
}
