// Native startup is a source-checkout command. Load Host only when the user selects this mode.
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { DeployError } from "../deploy/source.js";

export async function nativeConfig(existing: Map<string, Buffer>, owner: string, env: Record<string, string | undefined>, workspace?: string, hostFile?: string) {
  const previous = existing.get("mau.json");
  const { kernels } = await import("@olorinm/agent-host/capabilities");
  const { configSchema } = await import("@olorinm/agent-host/server");
  const installed = kernels.filter(kernel => (env.PATH ?? "").split(delimiter).some(dir => {
    try { const file = join(dir, kernel); accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
  })).filter(kernel => configSchema.safeParse({ runtimes: [{ id: kernel, kernel, cwd: "." }] }).success);
  const previousHost = existing.get("native-host.json");
  const input = hostFile ? JSON.parse(readFileSync(hostFile, "utf8")) : previousHost ? JSON.parse(previousHost.toString()) :
    { workspaceFiles: true, interactionTimeoutMs: 600_000, runtimes: [] };
  if (!hostFile) {
    // Every start offers the kernels installed by now, in the directory the others work in. A runtime already there
    // stays, also when its command has gone: partners may be bound to its profile, and Host reports the command.
    const runtimes: Array<{ id: string; kernel: string; cwd: string }> = input.runtimes ??= [];
    const shared = new Set(runtimes.map(runtime => runtime.cwd));
    for (const kernel of installed)
      if (!runtimes.some(runtime => runtime.kernel === kernel || runtime.id === kernel))
        runtimes.push({ kernel, id: kernel, cwd: shared.size === 1 ? [...shared][0]! : "." });
  }
  if (!input.runtimes?.length) throw new DeployError("native_runtimes_missing", "No Agent Host kernels were found on PATH.", "Install a kernel or use --host-config FILE.");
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
      runtimeId: runtime.id, hostConfigFile: "native-host.json", idlePauseSeconds: 600,
      otherKernels: [...offered.values()].slice(1).map(other => ({ kernel: other.kernel, runtimeId: other.id })) };
  });
  const mau = previous ? JSON.parse(previous.toString()) : { nativeWork: { partnerTools: true } };
  // The runtimes decide which profiles there are and what they run. What the owner changed in a profile stays.
  const kept = new Map<string, object>((mau.environments?.profiles ?? []).map((profile: { id: string }) => [profile.id, profile]));
  mau.environments = { execution: "native", configFile: "native-host.json", profiles: profiles.map(profile =>
    ({ ...profile, ...kept.get(profile.id), kernel: profile.kernel, runtimeId: profile.runtimeId, otherKernels: profile.otherKernels })) };
  return { mau, files: [["native-host.json", Buffer.from(JSON.stringify(config, null, 2) + "\n")]] as Array<[string, Buffer]> };
}
