import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findCodex, findTool } from "./codex.js";
const run = promisify(execFile);
export const warnings = ["Native partners run without container isolation and can use your files, credentials and network."];
export async function installedKernels(cwd = process.cwd()) {
  const { availableKernels } = await import("@olorinm/agent-host/server");
  const available = new Set<string>(await availableKernels(cwd));
  const installed = new Set(available);
  const codex = findCodex({ cwd });
  const commands = { agy: findTool("agy",{cwd}), claude: findTool("claude",{cwd}), codex: codex?.command };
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
  const kernels = await Promise.all([...new Set(["agy","codex","claude",...installed])].map(async kernel => {
    const command = kernel === "agy" || kernel === "codex" || kernel === "claude" ? commands[kernel] : undefined;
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
