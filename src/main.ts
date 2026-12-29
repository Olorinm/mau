#!/usr/bin/env node
import { loadServiceConfig } from "@agent-router/server";
import { createMau, startFailure } from "./app.js";
import { SelfUpdate } from "./cli/self-update.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startLocalConnectors } from "./local-connectors.js";
import { localOwner, localLogin } from "./local-login.js";
import { demandServer } from "./cloud-demand.js";
import { probeService, webBuild } from "./cli/restart-probe.js";

const optionsFile = process.env.MAU_CONFIG_FILE;
if (!optionsFile) throw new Error("MAU_CONFIG_FILE_required");
const config = loadServiceConfig(), host = process.env.HOST ?? "127.0.0.1";
// Local mode replaces the edge identity with one owner token, on a loopback address only.
const port = Number(process.env.PORT ?? "8790");
const authenticate = process.env.MAU_LOCAL_TOKEN_FILE ? localLogin(process.env.MAU_LOCAL_TOKEN_FILE, host, config, optionsFile, port) : undefined;
const nativeRoot = process.env.MAU_NATIVE_ROOT;
if (nativeRoot && !authenticate) throw new Error("native_environments_require_local_login");
const updates = nativeRoot ? new SelfUpdate() : undefined;
const detached = !!process.env.MAU_PROCESS_SUPERVISOR_PID && !!updates?.prefix;
const supervisor = Number(detached ? process.env.MAU_PROCESS_SUPERVISOR_PID : process.env.MAU_MACOS_SUPERVISOR_PID);
const restart = nativeRoot && (detached || process.platform === "darwin") && supervisor > 1 && supervisor === process.ppid ? {
  handoff: (): boolean => (process.platform === "darwin" || process.platform === "linux") && mau.environments.supportsHandoff,
  pid: supervisor, expected: () => updates?.expected() ?? webBuild(process.env.MAU_WEB_ROOT),
  sourceTarget: () => updates?.sourceTarget(),
  probe: () => probeService(`http://${host}:${port}`, updates?.runningBuild?.buildId),
  // Only an authenticated restart opts into handoff. An ordinary TERM/INT/HUP remains an explicit stop.
  stop: () => {
    if (process.ppid !== supervisor) throw new Error("launch_agent_changed");
    void stop("restart");
  },
} : undefined;
const stateDir = process.env.MAU_STATE ?? "state/mau";
const settings = JSON.parse(readFileSync(optionsFile, "utf8"));
const local = authenticate ? await startLocalConnectors(settings,localOwner(config.serverName),join(stateDir,"connectors")) : {};
const mau = createMau({ ...config, stateDir }, optionsFile, authenticate ? { router: { authenticate } } : {},
  { ...local, ...(updates ? { updates } : {}), ...(restart ? { restart } : {}), ...(process.env.MAU_WEB_ROOT ? { webRoot: process.env.MAU_WEB_ROOT } : {}), ...(authenticate ? { desktopProof: authenticate.desktopProof } : {}) });
const server = mau.app.listen(port, host);
mau.attach(server);
const control = process.env.MAU_DEMAND_TOKEN && !authenticate
  ? demandServer(mau, process.env.MAU_DEMAND_TOKEN, process.env.MAU_FEISHU_WEBHOOK_APP ?? "") : undefined;
let stopping: Promise<void> | undefined;
function stop(mode: "restart" | "stop" = "stop"): Promise<void> {
  return stopping ??= (async () => {
    try {
      control?.close(); control?.closeAllConnections();
      server.close(); server.closeAllConnections();
    } finally {
      await mau.close(mode);
    }
    if (mode === "restart") process.exitCode = 75;
  })().catch(() => {
    process.stderr.write(JSON.stringify({ event: "mau.shutdown_failed" }) + "\n");
    process.exitCode = 1;
  });
}
// A terminal signal can arrive directly and through the supervisor while stores close.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { void stop(); });
// A port that is taken, or any other listen failure, ends the process instead of leaving it without a server.
server.once("error", async error => { process.stderr.write(startFailure(error) + "\n"); await stop(); process.exitCode = 1; });
mau.start().then(() => {
  if (!stopping) control?.listen(8791,host);
  process.stdout.write(JSON.stringify({ event: "mau.started" }) + "\n");
  if (!stopping && mau.restart) void mau.restart.ready().then(result => {
    if (result) process.stdout.write(JSON.stringify({ event: "mau.restart_checked", ...result }) + "\n");
  }).catch(() => process.stderr.write(JSON.stringify({ event: "mau.restart_check_failed" }) + "\n"));
})
  .catch(async (error: unknown) => { process.stderr.write(startFailure(error) + "\n"); await stop(); process.exitCode = 1; });
