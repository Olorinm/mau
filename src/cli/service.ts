import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { systemRuntime } from "../deploy/effects.js";
import { privateFile } from "../files.js";
import { fail, text, type Command, type Invocation } from "./command.js";
import { portFree } from "./local.js";
import {
  launchAgentLabel,
  launchctl,
  readAgentState,
  renderLaunchAgentPlist,
  uid,
  parsePort,
  insideAgent,
} from "./macos.js";
import { probeService, webBuild } from "./restart-probe.js";
import { configDirectory, readSession } from "./session.js";
import { desktopPath, installPrefix, SelfUpdate } from "./self-update.js";
import { existingMauBundle } from "./macos-bundle.js";
import { warnings } from "./preflight.js";

type Receipt = { pid: number; port: number; root: string; managedBy: "launchd" | "process" };
function receipt(dir: string): Receipt | undefined {
  try {
    const r = JSON.parse(readFileSync(join(dir, "service.json"), "utf8"));
    if (
      Number.isInteger(r.pid) &&
      r.pid > 1 &&
      Number.isInteger(r.port) &&
      r.port > 0 &&
      r.port < 65536 &&
      typeof r.root === "string" &&
      ["launchd", "process"].includes(r.managedBy)
    )
      return r;
  } catch {
    /* The service has not published a receipt. */
  }
}
const label = launchAgentLabel("native");
const urlOf = (port: number) => "http://127.0.0.1:" + port;
function alive(r: Receipt, dir: string) {
  if (r.managedBy === "launchd") return process.platform === "darwin" && readAgentState(label).pid === r.pid;
  const command = spawnSync("/bin/ps", ["-ww", "-p", String(r.pid), "-o", "command="], { encoding: "utf8" }).stdout?.trim();
  return !!command?.endsWith(join(r.root, "dist/cli.js") + " local --mode native --port " + r.port + " --dir " + dir);
}
async function local(dir: string, r: Receipt, path: string, body?: unknown) {
  if (!alive(r, dir)) return;
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  const reply = await fetch(urlOf(r.port) + path, {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!reply.ok) return;
  return reply.json();
}
async function service(action: string, { options, signal, note }: Invocation) {
  if (text(options.mode) && options.mode !== "native") fail("native_only_option");
  const runtime = systemRuntime(),
    config = resolve(configDirectory()),
    dir = join(config, "native");
  const before = receipt(dir),
    port = parsePort(text(options.port) ?? before?.port?.toString()),
    url = urlOf(port);
  const running = before && alive(before, dir);
  const session = readSession(),
    remote = session && !("login" in session);
  const info = { mode: "native", url, warnings, ...(remote ? { target: "MAU_TARGET=native" } : {}) };
  const plist = join(runtime.home, "Library", "LaunchAgents", label + ".plist");
  if (action === "status")
    return {
      ...info,
      running: !!running,
      ...(running ? { pid: before.pid, ...(await probeService(urlOf(before.port))) } : { healthy: false }),
    };
  if (action === "stop") {
    if (!before || !running) {
      if (before && await portFree(before.port)) await (await import("./native-config.js")).stopRemainingHosts(dir);
      return { running: false };
    }
    const state = await local(dir, before, "/_mau/v1/local/idle");
    if (!state?.idle) return fail("stop_requires_idle_service");
    if (!alive(before, dir)) return fail("service_changed");
    if (before.managedBy === "launchd") {
      if (launchctl("bootout", "gui/" + uid() + "/" + label).status !== 0) fail("launch_agent_stop_failed");
      rmSync(plist, { force: true });
    } else process.kill(before.pid, "SIGTERM");
    for (let i = 0; i < 120; i++) {
      if (!alive(before, dir) && (await portFree(before.port))) {
        await (await import("./native-config.js")).stopRemainingHosts(dir);
        return { running: false };
      }
      await delay(250);
    }
    return fail("local_stop_timeout");
  }
  if (!existsSync(join(runtime.root, "dist/main.js")) || !existsSync(join(runtime.root, "web/dist/index.html")))
    return fail("native_runtime_missing");
  if (remote) note("Remote login preserved. Use MAU_TARGET=native for local commands.");
  const launch = process.platform === "darwin" && !options.temporary;
  if (running && before.port !== port) return fail("local_session_mismatch");
  if (running && (before.root !== runtime.root || options.restart)) {
    const prefix = installPrefix(runtime.root);
    if (before.managedBy !== "launchd" && (!prefix || installPrefix(before.root) !== prefix)) return fail("stop_before_restart");
    const fromHost = insideAgent(before.pid, dir);
    const expected = webBuild(join(runtime.root, "web/dist"));
    const plan = await local(dir, before, "/_mau/v1/local/restart", { pid: before.pid, fromHost, ...(expected ? {expected} : {}) });
    if (!plan) return fail("restart_requires_idle_service");
    if (plan.status === "scheduled" && (!options.wait || fromHost)) return { ...info, ...plan };
  } else if (!running) {
    if (!(await portFree(port))) fail("port_in_use");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (launch) {
      if (readAgentState(label).pid || existsSync(plist)) return fail("existing_launch_agent");
      // Runtime releases share the stable current symlink, including on launchd KeepAlive restarts.
      const current = resolve(runtime.root, "../../current");
      const bundled = existsSync(current) && realpathSync(current) === realpathSync(runtime.root);
      privateFile(
        plist,
        renderLaunchAgentPlist({
          label,
          nodeExec: bundled ? join(current, "bin/node") : process.execPath,
          repoRoot: bundled ? current : runtime.root,
          home: runtime.home,
          dir,
          port,
          mode: "native",
          managedConfig: config,
        }),
      );
      if (launchctl("bootstrap", "gui/" + uid(), plist).status !== 0) {
        rmSync(plist, { force: true });
        return fail("launch_agent_bootstrap_failed");
      }
    } else {
      const log = openSync(join(dir, "service.log"), "a", 0o600);
      try {
        const child = spawn(
          process.execPath,
          [join(runtime.root, "dist/cli.js"), "local", "--mode", "native", "--port", String(port), "--dir", dir],
          {
            cwd: runtime.root,
            env: { ...process.env, MAU_MANAGED_START: "1" },
            detached: true,
            stdio: ["ignore", "ignore", log],
          },
        );
        child.unref();
      } finally {
        closeSync(log);
      }
    }
  }
  for (const end = Date.now() + (options.wait ? 120000 : 30000); Date.now() < end && !signal.aborted; ) {
    const r = receipt(dir);
    if (
      r &&
      r.port === port &&
      r.root === runtime.root &&
      (!options.restart || !running || before.pid !== r.pid) &&
      (await local(dir, r, "/_mau/v1/account").catch(() => null))?.owner === "@owner:localhost"
    ) {
      const { healthy, buildId } = await probeService(url);
      const expected = webBuild(join(runtime.root, "web/dist"));
      if (healthy && (!expected || buildId === expected)) {
        note("Mau is ready at " + url + ". " + warnings[0]);
        if (!options["no-open"]) {
          if (process.platform === "darwin" && !options.browser) {
            for (const path of new Set([desktopPath(installPrefix(runtime.root)), join(runtime.home, "Applications/Mau.app"), "/Applications/Mau.app"])) {
              try {
                if (existingMauBundle(path) && spawnSync("/usr/bin/open", ["-a", path], { stdio: "ignore", timeout: 5000 }).status === 0)
                  return { ...info, running: true, pid: r.pid, healthy, buildId };
              } catch { /* Skip unrelated bundles. */ }
            }
          }
          const token = readFileSync(join(dir, "token"), "utf8").trim();
          spawnSync(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url + "/#token=" + token], {
            stdio: "ignore",
            timeout: 5000,
          });
        }
        return { ...info, running: true, pid: r.pid, healthy, buildId };
      }
    }
    await delay(300);
  }
  return fail("local_server_did_not_start", { log: join(dir, "service.log") });
}
export const serviceCommands: Command[] = (["up", "status", "stop"] as const).map(
  (action): Command => ({
    path: [action],
    summary: {
      up: "Start native Mau and open the console.",
      status: "Check native Mau.",
      stop: "Stop an idle managed service.",
    }[action],
    options:
      action === "up"
        ? {
            mode: { type: "string", value: "native", help: "Native execution without container isolation." },
            port: { type: "string", value: "PORT", help: "Loopback port." },
            wait: { type: "boolean", help: "Wait up to two minutes for readiness." },
            temporary: { type: "boolean", help: "Run without installing a LaunchAgent." },
            restart: { type: "boolean", help: "Restart the managed service while retaining live native Hosts." },
            browser: { type: "boolean", help: "Open the default browser instead of Mau.app." },
            "no-open": { type: "boolean", help: "Do not open Mau.app or a browser." },
          }
        : {},
    run: (invocation) => service(action, invocation),
  }),
);

serviceCommands.push({
  path: ["update"],
  summary: "Check or prepare a newer installed runtime. Source checkouts are skipped.",
  options: {
    check: { type: "boolean", help: "Check releases without writing files." },
    restart: { type: "boolean", help: "Restart the managed service and upgrade each native Host after its runs finish." },
  },
  run: async ({ options, signal }) => {
    const updater = new SelfUpdate();
    if (options.check || !options.restart || !updater.prefix) return updater.update(!!options.check, signal);
    const dir = resolve(configDirectory(), "native"), running = receipt(dir);
    if (!running || !alive(running, dir)) return { ...await updater.update(false, signal), restart: "not_running" };
    if (installPrefix(running.root) !== updater.prefix) return fail("different_runtime_running");
    // If the daemon already prepared an update, the restart must work offline.
    const serviceUpdate = new SelfUpdate(running.root);
    const prepared = serviceUpdate.status();
    const state = prepared.status === "ready" ? prepared : await serviceUpdate.update(false, signal);
    if (state.status !== "ready") return state;
    const restart = await local(dir, running, "/_mau/v1/local/restart", {
      pid: running.pid, fromHost: insideAgent(running.pid, dir), expected: updater.expected() ?? undefined,
    });
    if (!restart) return fail("restart_unavailable");
    return { ...state, restart };
  },
});
