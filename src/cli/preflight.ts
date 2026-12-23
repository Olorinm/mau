import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findCodex, findTool, isLocalKernel, localKernels } from "./codex.js";
const run = promisify(execFile);
export const warnings = ["Native partners run without container isolation and can use your files, credentials and network."];
export async function installedKernels(cwd = process.cwd()) {
  const { availableKernels } = await import("@olorinm/agent-host/server");
  const available = new Set<string>(await availableKernels(cwd));
  const installed = new Set(available);
  const codex = findCodex({ cwd });
  const commands = { agy: findTool("agy",{cwd}), claude: findTool("claude",{cwd}), codex: codex?.command,
    pi: findTool("pi", {cwd}), hermes: findTool("hermes", {cwd}), opencode: findTool("opencode", {cwd}) };
  for (const [kernel, command] of Object.entries(commands)) {
    if (command) installed.add(kernel);
    else if (process.platform !== "win32") installed.delete(kernel);
  }
  return { available, installed, codex, commands };
}

type Auth = "authenticated" | "unauthenticated" | "timeout" | "unknown" | "checking";
export type ProbeCache = Map<string,{ command:string; until:number; result:Promise<Auth> }>;
export async function probeLogin(kernel:string, command:string, timeout = 9000): Promise<Auth> {
  try {
    const deadline = Date.now() + timeout;
    const inspect = async (...args: string[]) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Object.assign(new Error("probe_timeout"), { killed: true });
      const { stdout } = await run(command, args, {timeout:remaining, killSignal:"SIGKILL", maxBuffer:1024*1024});
      return stdout.replace(/\x1b\[[0-9;]*m/g, "").trim();
    };
    if (kernel === "pi") {
      // No provider is selected in Mau. Pi lists only models available with the current
      // credentials, including environment keys. An empty catalog also exits successfully.
      const list = await inspect("--offline", "--no-extensions", "--no-approve", "--list-models");
      if (/no models available/i.test(list)) return "unauthenticated";
      const rows = list.split(/\r?\n/);
      const header = rows.findIndex(row => /^provider\s+model\b/i.test(row));
      if (header < 0) return "unknown";
      const providers = new Set(rows.slice(header + 1).flatMap(row => /^([\w.-]+)\s+\S+/.exec(row)?.[1] ?? []));
      // A listed OAuth provider can have an expired token. Never request the credential itself.
      let result: Auth = providers.size ? "unauthenticated" : "unknown";
      for (const provider of providers) {
        try {
          const check = JSON.parse(await inspect("auth", "check", "--provider", provider, "--json", "--no-refresh"));
          if (check.status === "ready") return "authenticated";
          if (check.status !== "not_ready") result = "unknown";
        } catch (error) {
          const failure = error as { killed?:boolean; stdout?:string };
          if (failure.killed) return "timeout";
          if (!/"status"\s*:\s*"not_ready"/.test(failure.stdout ?? "")) result = "unknown";
        }
      }
      return result;
    }
    if (kernel === "hermes") {
      // The singular Provider is a preference, Providers is the authenticated list.
      const summary = await inspect("status");
      const connected = /^\s*Providers:[ \t]*(.+)$/im.exec(summary)?.[1]?.trim();
      if (!connected || connected === "unknown") return "unknown";
      if (connected === "none connected" || /^\s*Model:\s*\(not set\)/im.test(summary)) return "unauthenticated";
      return "authenticated";
    }
    if (kernel === "opencode") {
      try {
        const accounts = JSON.parse(await inspect("auth", "list", "--format", "json"));
        return Array.isArray(accounts) ? (accounts.length ? "authenticated" : "unauthenticated") : "unknown";
      } catch (error) {
        // OpenCode 1.x has only the human-readable credential and environment counts.
        if ((error as {killed?:boolean}).killed) return "timeout";
        const list = await inspect("auth", "list");
        const counts = [...list.matchAll(/(\d+) (?:credentials?|environment variables?)\b/gi)];
        if (/no authenticated integrations/i.test(list)) return "unauthenticated";
        return !counts.length ? "unknown" : counts.some(m => Number(m[1]) > 0) ? "authenticated" : "unauthenticated";
      }
    }
    if (!["agy", "codex", "claude"].includes(kernel)) return "unknown";
    const args = kernel === "agy" ? ["login","--status"] : kernel === "codex" ? ["login","status"] : ["auth","status","--json"];
    const { stdout } = await run(command, args, {timeout, killSignal:"SIGKILL", maxBuffer:256*1024});
    if (kernel !== "claude") return "authenticated";
    const { loggedIn } = JSON.parse(stdout);
    if (typeof loggedIn === "boolean") return loggedIn ? "authenticated" : "unauthenticated";
  } catch (error) {
    const { stdout, stderr, code, killed } = error as { stdout?:string; stderr?:string; code?:number|string; killed?:boolean };
    if (killed) return "timeout";
    if ((kernel === "agy" && code === 1) || /not logged in|"loggedIn"\s*:\s*false/i.test([stdout,stderr].join(" "))) return "unauthenticated";
  }
  return "unknown";
}

// A plan can return while one process is still probing. Its eventual result is
// available to later polls, even if that CLI takes longer than a polling interval.
export async function preflight({cache = new Map() as ProbeCache, refresh = false, quick = false} = {}) {
  const { installed,commands } = await installedKernels();
  const kernels = await Promise.all([...new Set([...localKernels,...installed])].map(async kernel => {
    const command = isLocalKernel(kernel) ? commands[kernel] : undefined;
    let auth:Auth = "unknown";
    if (!command) cache.delete(kernel);
    else {
      let entry = cache.get(kernel);
      if (!entry || entry.command !== command || entry.until <= Date.now() || (refresh && entry.until !== Infinity)) {
        const next = { command, until:Infinity, result:probeLogin(kernel,command).finally(() => { next.until = Date.now()+5000; }) };
        cache.set(kernel,entry = next);
      }
      if (quick) {
        let timer:NodeJS.Timeout | undefined;
        auth = await Promise.race([entry.result,new Promise<Auth>(done=>{timer=setTimeout(()=>done("checking"),850);})]);
        clearTimeout(timer);
      } else auth = await entry.result;
    }
    const status = !installed.has(kernel) ? "missing" : auth === "authenticated" ? "ready"
      : auth === "unauthenticated" ? "signedOut" : auth;
    return { kernel, installed:installed.has(kernel), auth, status, modelSource:"unknown" };
  }));
  const docker = quick ? undefined : await run("docker", ["info","--format","{{.ServerVersion}}"], {timeout:3000}).then(()=>true,()=>false);
  return { node:process.versions.node,docker,kernels,warnings,recommendedMode:"native" };
}
