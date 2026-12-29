// Only the full runtime and source distributions include Host. Load Host only when the user selects this mode.
import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalKernel, localKernels } from "./codex.js";
import { installedKernels } from "./preflight.js";
import { DeployError } from "../deploy/source.js";

export async function nativeConfig(existing: Map<string, Buffer>, owner: string, workspace?: string, hostFile?: string) {
  const previous = existing.get("mau.json");
  const previousHost = existing.get("native-host.json");
  const input = hostFile ? JSON.parse(readFileSync(hostFile, "utf8")) : previousHost ? JSON.parse(previousHost.toString()) :
    { workspaceFiles: true, runtimes: [] };
  const standby: string[] = [];
  if (!hostFile) {
    // The Host decides which kernels this machine can run; it knows the ones that need no command of their own.
    const cwd = workspace ? realpathSync(workspace) : process.cwd();
    const { available,installed,commands } = await installedKernels(cwd);
    // Every start offers the kernels installed by now, in the directory the others work in. A runtime already there
    // stays, also when its command has gone: partners may be bound to its profile, and Host reports the command.
    const runtimes: Array<{ id: string; kernel: string; cwd: string; command?: string; args?: string[]; agyProcessMode?: string; agyToolTransport?: string }> = input.runtimes ??= [];
    const shared = new Set(runtimes.map(runtime => runtime.cwd));
    // Reserve lazy Host entries for tools installed while the starter page is open.
    // Only the auto-configured local Host can add these, never an explicit --host-config.
    const priorStandby: string[] = previous ? JSON.parse(previous.toString()).environments?.standby ?? [] : [];
    for (const kernel of new Set([...available, ...installed, ...localKernels])) {
      const existing = runtimes.find(runtime => runtime.kernel === kernel || runtime.id === kernel);
      // Host embeds Pi. Its standalone CLI is only needed for the sign-in flow.
      const legacySlot = (kernel === "hermes" || kernel === "opencode") && existing?.id === kernel && !existing.command;
      if (kernel !== "pi" && !installed.has(kernel) && (!existing || priorStandby.includes(kernel) || legacySlot))
        standby.push(kernel);
      const command = isLocalKernel(kernel) && kernel !== "pi" ? commands[kernel] : undefined;
      if (existing && existing.id === kernel && command && (!existing.command || priorStandby.includes(kernel))) existing.command = command;
      if (!existing)
        runtimes.push({ kernel, id: kernel, cwd: shared.size === 1 ? [...shared][0]! : ".", ...(command ? {command} : {}) });
    }
    if (process.platform === "darwin") {
      for (const runtime of runtimes) {
        if (runtime.kernel !== "agy" || runtime.args !== undefined) continue;
        runtime.agyProcessMode ??= "single";
        runtime.agyToolTransport ??= "auto";
      }
    }
  }
  if (!input.runtimes?.length) throw new DeployError("native_runtimes_missing", "No Agent Host kernels were found on this machine.", "Install a kernel or use --host-config FILE.");
  const { configSchema } = await import("@olorinm/agent-host/server");
  delete input.interactionTimeoutMs;
  const config = configSchema.parse(input);
  const folder = (path: string) => { const dir = realpathSync(path); if (!statSync(dir).isDirectory()) throw new DeployError("invalid_native_workspace", dir); return dir; };
  for (const runtime of config.runtimes) {
    if (workspace) runtime.cwd = folder(workspace);
    else if (hostFile) runtime.cwd = folder(resolve(dirname(hostFile), runtime.cwd));
    if (hostFile && runtime.additionalDirectories) runtime.additionalDirectories = runtime.additionalDirectories.map(path => resolve(dirname(hostFile), path));
    if (hostFile && runtime.command?.startsWith(".")) runtime.command = resolve(dirname(hostFile), runtime.command);
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(runtime.id)) throw new DeployError("invalid_native_profile_id", runtime.id);
  }
  const ids = new Set(config.runtimes.map(runtime => runtime.id));
  if (ids.size !== config.runtimes.length) throw new DeployError("duplicate_native_runtime_id");
  const profiles = config.runtimes.map(runtime => {
    const offered = new Map([[runtime.kernel, runtime]]);
    for (const other of config.runtimes) if (other.cwd === runtime.cwd && !offered.has(other.kernel)) offered.set(other.kernel, other);
    return { id: runtime.id, label: runtime.id, owners: [owner], provider: "native", template: "native", kernel: runtime.kernel,
      runtimeId: runtime.id, hostConfigFile: "native-host.json",
      otherKernels: [...offered.values()].slice(1).map(other => ({ kernel: other.kernel, runtimeId: other.id })) };
  });
  // One environment is one Host process on this machine, started by Agent Environment's native provider with the
  // configuration Mau writes when the Host is ready for it. A verified survivor keeps its loopback port.
  const hostCli = join(dirname(fileURLToPath(import.meta.resolve("@olorinm/agent-host/server"))), "cli.js");
  const hostVersion = JSON.parse(readFileSync(new URL("../../components.json", import.meta.url), "utf8")).version;
  const providers = { providers: [{ id: "native", kind: "native", hostVersion, root: "native-environments",
    command: [process.execPath, hostCli, "serve", "--config", "host.json", "--host", "127.0.0.1", "--port", "{port}",
      "--token-file", "token", "--ready-file", "ready.json"] }] };
  const mau = previous ? JSON.parse(previous.toString()) : { nativeWork: { partnerTools: true } };
  // The runtimes decide which profiles there are and what they run. What the owner changed in a profile stays.
  const kept = new Map<string, object>((mau.environments?.profiles ?? []).map((profile: { id: string }) => [profile.id, profile]));
  mau.environments = { execution: "native", ...(standby.length ? { standby } : {}), configFile: "providers.json", profiles: profiles.map(profile =>
    ({ ...profile, ...kept.get(profile.id), kernel: profile.kernel, runtimeId: profile.runtimeId, otherKernels: profile.otherKernels })) };
  return { mau, files: [["native-host.json", Buffer.from(JSON.stringify(config, null, 2) + "\n")],
    ["providers.json", Buffer.from(JSON.stringify(providers, null, 2) + "\n")]] as Array<[string, Buffer]> };
}

/** Explicit stops also cover a coordinator that died during a handoff. Never race the next coordinator. */
export async function stopRemainingHosts(dir: string) {
  const file = join(dir, "config/providers.json"), state = join(dir, "state/mau/environments.sqlite");
  if (!existsSync(file) || !existsSync(state) || !globSync("config/native-environments/*/workload.json", { cwd: dir }).length) return;
  const { DurableStore } = await import("@agent-router/server");
  const { loadConfiguration } = await import("@olorinm/agent-environment");
  const provider = (await loadConfiguration(file)).provider("native");
  const store = new DurableStore(state, "localhost", "environment_coordinator_already_running");
  const lease = crypto.randomUUID();
  try {
    const until = Date.now() + 32_000;
    while ((store.lease.current()?.expires ?? 0) > Date.now() && Date.now() < until)
      await new Promise(resolve => setTimeout(resolve, 250));
    store.acquireLease(lease);
    try { await provider.closeWorkloads?.("stop"); }
    finally { store.releaseLease(lease); }
  } finally { store.close(); }
}
