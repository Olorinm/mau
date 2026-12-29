// `mau macos`: build, install, launch and manage the native macOS Swift desktop app (`Mau.app`) and its LaunchAgent.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { systemRuntime } from "../deploy/effects.js";
import { DeployError, Source } from "../deploy/source.js";
import { fail, text, yes, type Command, type Invocation } from "./command.js";
import { bundleId, existingMauBundle } from "./macos-bundle.js";
import { probeService, webBuild } from "./restart-probe.js";
import { configDirectory, readSession } from "./session.js";

const HOST = "127.0.0.1";
const DEFAULT_APP = "/Applications/Mau.app";

function assertMacOS() {
  if (process.platform !== "darwin") fail("macos_required", { platform: process.platform });
}

export function launchAgentLabel(mode: "native" | "docker") {
  return mode === "native" ? "com.local.mau-native" : "com.local.mau-local";
}

function parseMode(raw: string | undefined): "native" | "docker" {
  const mode = raw ?? "native";
  if (mode !== "native" && mode !== "docker") return fail("invalid_local_mode", { value: mode });
  return mode;
}

export function parsePort(raw: string | undefined): number {
  const port = Number(raw ?? "8790");
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("invalid_port", { value: raw });
  return port;
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function cleanServicePath(nodeExec: string, home: string): string {
  const entries = [
    dirname(nodeExec),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(entries.filter(Boolean))].join(":");
}

export function renderLaunchAgentPlist(params: {
  label: string;
  nodeExec: string;
  repoRoot: string;
  home: string;
  dir: string;
  mode: "native" | "docker";
  port: number;
  managedConfig?: string;
  workspace?: string | undefined;
  hostConfig?: string | undefined;
}): string {
  const programArgs = [
    params.nodeExec,
    "dist/cli.js",
    "local",
    "--mode",
    params.mode,
    "--port",
    String(params.port),
    "--dir",
    params.dir,
    ...(params.workspace ? ["--workspace", resolve(params.workspace)] : []),
    ...(params.hostConfig ? ["--host-config", resolve(params.hostConfig)] : []),
  ];
  const argsXml = programArgs.map(arg => `    <string>${xmlEscape(arg)}</string>`).join("\n");
  const envPath = cleanServicePath(params.nodeExec, params.home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(params.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(params.repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    ${params.managedConfig ? "<key>MAU_MANAGED_START</key><string>1</string><key>MAU_CONFIG_DIR</key><string>"+xmlEscape(params.managedConfig)+"</string>" : ""}
    <key>HOME</key>
    <string>${xmlEscape(params.home)}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(params.dir, "console.json"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(params.dir, "service.log"))}</string>
</dict>
</plist>
`;
}

export function uid(): string {
  if (typeof process.getuid === "function") return String(process.getuid());
  return execFileSync("id", ["-u"], { encoding: "utf8" }).trim();
}

export function launchctl(...args: string[]) {
  return spawnSync("/bin/launchctl", args, { encoding: "utf8" });
}

async function serviceReachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/_mau/v1/info`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitReachable(url: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    if (signal.aborted) return false;
    if (await serviceReachable(url)) return true;
    await delay(300);
  }
  return false;
}

export function findInstalledMacApp(explicit?: string, repoRoot?: string): string | undefined {
  const home = homedir();
  const candidates = [
    ...(explicit ? [resolve(explicit)] : []),
    DEFAULT_APP,
    join(home, "Applications", "Mau.app"),
    ...(repoRoot ? [join(repoRoot, "macos", "build", "Mau.app")] : []),
  ];
  return candidates.find(candidate => existsSync(candidate));
}

function resolveAppPath(explicit?: string): string {
  if (explicit) return resolve(explicit);
  return DEFAULT_APP;
}

export function readAgentState(label: string) {
  const probe = launchctl("print", `gui/${uid()}/${label}`);
  if (probe.status !== 0) return { running: false, pid: null as number | null };
  const output = probe.stdout ?? "";
  const running = /\bstate\s*=\s*running\b/.test(output);
  const pidMatch = output.match(/\bpid\s*=\s*(\d+)\b/);
  return { running, pid: pidMatch ? Number(pidMatch[1]) : null };
}

export function isNativeLaunchAgent() {
  return process.platform === "darwin" && process.ppid === 1 && readAgentState(launchAgentLabel("native")).pid === process.pid;
}

/** Adopted Hosts are no longer descendants of this supervisor. Their own CLI requests must still drain. */
export function insideAgent(pid: number, directory?: string) {
  const roots = new Set([pid]);
  if (directory) {
    for (const path of globSync("config/native-environments/*/workload.json", { cwd: directory })) {
      try { roots.add(JSON.parse(readFileSync(join(directory, path), "utf8")).pid); }
      catch { /* A workload was removed during inspection. */ }
    }
  }
  const parents = new Map<number, number>();
  const output = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout;
  for (const line of (output ?? "").split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child && parent) parents.set(child, parent);
  }
  for (let p = process.ppid, count = 0; p > 1 && count < 100; count++, p = parents.get(p) ?? 0)
    if (roots.has(p)) return true;
  return false;
}

function relaunchDesktopApp(appPath: string) {
  spawnSync("/usr/bin/osascript", ["-e", `tell application id "${bundleId}" to quit`], { stdio: "ignore" });
  spawnSync("/bin/sleep", ["0.4"], { stdio: "ignore" });
  const opened = spawnSync("/usr/bin/open", ["-a", appPath], { encoding: "utf8" });
  if (opened.status !== 0) fail("macos_app_open_failed", { app: appPath, detail: (opened.stderr || opened.stdout || "").trim() });
}

async function installMacApp({ options, note, signal }: Invocation) {
  assertMacOS();
  const runtime = systemRuntime();
  const source = new Source(runtime);
  try {
    source.assertCheckout("local");
  } catch (error) {
    if (error instanceof DeployError) fail(error.code, { ...(error.detail ? { detail: error.detail } : {}), ...(error.fix ? { fix: error.fix } : {}) });
    throw error;
  }
  const buildScript = source.path("macos", "build.sh");
  if (!existsSync(buildScript)) fail("macos_source_missing", { path: buildScript });

  const mode = parseMode(text(options.mode));
  const port = parsePort(text(options.port));
  const url = `http://${HOST}:${port}`;
  const defaultDir = join(configDirectory(runtime.env, runtime.home), mode === "native" ? "native" : "local");
  const dir = resolve(text(options.dir) ?? defaultDir);
  const appPath = resolveAppPath(text(options.app));
  const label = launchAgentLabel(mode);
  const noAgent = options["no-agent"] === true;
  const openAfter = options.open === true;

  existingMauBundle(appPath);
  note("Building the web console for Mau.app...");
  const web = spawnSync("npm", ["run", "build:web"], { cwd: source.root, encoding: "utf8" });
  if (web.status !== 0 || !existsSync(source.path("web", "dist", "index.html"))) {
    fail("macos_web_build_failed", { detail: (web.error?.message || web.stderr || web.stdout || "").trim().slice(-1000) });
  }

  note(`Building and installing Mau.app to ${appPath}...`);
  const built = spawnSync("/bin/bash", [
    buildScript,
    "--install", appPath,
    "--url", url,
    "--dir", dir,
    "--label", label,
  ], { cwd: source.root, encoding: "utf8" });
  if (built.status !== 0) {
    fail("macos_build_failed", { detail: (built.stderr || built.stdout || "").trim().slice(-1000) });
  }

  let launchAgent: { label: string; plist: string; installed: boolean; running: boolean; pid: number | null } | undefined;
  let reachable = await serviceReachable(url);

  if (!noAgent) {
    const plistDir = join(runtime.home, "Library", "LaunchAgents");
    const plistPath = join(plistDir, `${label}.plist`);
    mkdirSync(plistDir, { recursive: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(plistPath, renderLaunchAgentPlist({
      label,
      nodeExec: process.execPath,
      repoRoot: source.root,
      home: runtime.home,
      dir,
      mode,
      port,
      workspace: text(options.workspace),
      hostConfig: text(options["host-config"]),
    }), "utf8");

    note(`Configuring LaunchAgent ${label}...`);
    const target = `gui/${uid()}/${label}`;
    launchctl("bootout", target);
    await delay(400);
    const boot = launchctl("bootstrap", `gui/${uid()}`, plistPath);
    if (boot.status !== 0) {
      fail("launch_agent_bootstrap_failed", { label, plist: plistPath, detail: (boot.stderr || boot.stdout || "").trim() });
    }
    reachable = await waitReachable(url, 30_000, signal);
    const state = readAgentState(label);
    launchAgent = { label, plist: plistPath, installed: true, ...state };
  }

  if (openAfter) {
    note(`Opening ${appPath}...`);
    relaunchDesktopApp(appPath);
  }

  return {
    app: appPath,
    installed: existsSync(appPath),
    mode,
    url,
    dir,
    ...(launchAgent ? { launchAgent } : {}),
    reachable,
    opened: openAfter,
  };
}

async function openMacApp({ options }: Invocation) {
  assertMacOS();
  const source = new Source(systemRuntime());
  const appPath = findInstalledMacApp(text(options.app), existsSync(source.path("macos")) ? source.root : undefined);
  if (!appPath) return fail("macos_app_not_installed", { fix: "mau macos install --open" });
  const opened = spawnSync("/usr/bin/open", ["-a", appPath], { encoding: "utf8" });
  if (opened.status !== 0) fail("macos_app_open_failed", { app: appPath, detail: (opened.stderr || opened.stdout || "").trim() });
  return { app: appPath, opened: true };
}

async function statusMacApp({ options }: Invocation) {
  assertMacOS();
  const runtime = systemRuntime();
  const session = readSession(runtime.env, runtime.home);
  const localSession = session && "login" in session && session.login === "local" ? session : undefined;
  const mode = parseMode(text(options.mode) ?? (localSession?.mode === "native" ? "native" : "native"));
  const port = options.port !== undefined
    ? parsePort(text(options.port))
    : localSession?.url
      ? Number(new URL(localSession.url).port || "8790")
      : 8790;
  const url = `http://${HOST}:${port}`;
  const label = launchAgentLabel(mode);
  const plistPath = join(runtime.home, "Library", "LaunchAgents", `${label}.plist`);
  const source = new Source(runtime);
  const appPath = findInstalledMacApp(text(options.app), existsSync(source.path("macos")) ? source.root : undefined) ?? resolveAppPath(text(options.app));
  const agent = readAgentState(label);
  return {
    app: appPath,
    installed: existsSync(appPath),
    launchAgent: { label, plist: plistPath, installed: existsSync(plistPath), ...agent },
    url,
    reachable: await serviceReachable(url),
  };
}

async function restartMacAgent({ options, signal, client }: Invocation) {
  assertMacOS();
  const runtime = systemRuntime();
  const mode = parseMode(text(options.mode));
  const port = parsePort(text(options.port));
  const url = `http://${HOST}:${port}`;
  const label = launchAgentLabel(mode);
  const plistPath = join(runtime.home, "Library", "LaunchAgents", `${label}.plist`);
  const target = `gui/${uid()}/${label}`;
  const before = readAgentState(label), session = readSession();
  let requested = false, expected = webBuild(new Source(runtime).path("web", "dist"));
  if (mode === "native" && before.pid && session && "login" in session && session.mode === "native" && session.url !== url)
    return fail("local_session_mismatch");
  if (mode === "native" && before.pid && await serviceReachable(url)) {
    if (!session || !("login" in session) || session.url !== url || session.mode !== "native") return fail("local_session_mismatch");
    const fromHost = insideAgent(before.pid, dirname(session.tokenFile));
    const reply = await client().call("POST", "/_mau/v1/local/restart", { pid: before.pid, fromHost });
    if (reply.status === 404) {
      // One-time upgrade from a service without the idle guard. Never interrupt a running Host.
      if (fromHost) return fail("restart_requires_idle_service");
      let cursor: string | undefined;
      do {
        const page = await client().get("/_agent-router/v1/web/chats?limit=200" + (cursor ? "&cursor=" + cursor : ""));
        if (page.data.some((chat: { activeTurns: number }) => chat.activeTurns)) return fail("restart_requires_idle_service");
        cursor = page.next;
      } while (cursor);
    } else {
      const plan = client().result(reply);
      if (plan.status === "scheduled") return { ...plan, restarted: false, url, instruction: "Finish this turn. Mau will restart after active turns finish. Do not retry." };
      if (plan.status !== "restarting") return fail("invalid_restart_response");
      expected = plan.expected;
      requested = true;
    }
  }
  if (!requested) {
    // Let the supervisor release its store leases before KeepAlive starts the next instance.
    if (before.pid && mode === "native" && insideAgent(before.pid, session && "login" in session ? dirname(session.tokenFile) : undefined)) return fail("restart_requires_idle_service");
    let result = before.pid && mode === "native" ? launchctl("kill", "SIGTERM", target) : launchctl("kickstart", "-k", target);
    if (result.status !== 0 && existsSync(plistPath)) result = launchctl("bootstrap", `gui/${uid()}`, plistPath);
    if (result.status !== 0) fail("launch_agent_restart_failed", { label, detail: (result.stderr || result.stdout || "").trim(), fix: "mau macos install" });
  }
  for (const deadline = Date.now() + 90_000; !signal.aborted && Date.now() < deadline;) {
    await delay(500);
    const state = readAgentState(label);
    if (!state.running || !state.pid || state.pid === before.pid) continue;
    const { healthy, buildId } = await probeService(url);
    if (healthy && await serviceReachable(url) && (!expected || buildId === expected))
      return { launchAgent: { label, ...state }, restarted: true, url, reachable: true, buildId };
  }
  return fail("launch_agent_restart_unconfirmed", { label, url, expected });
}

async function uninstallMacApp({ options }: Invocation) {
  assertMacOS();
  const runtime = systemRuntime();
  const mode = parseMode(text(options.mode));
  const label = launchAgentLabel(mode);
  const plistPath = join(runtime.home, "Library", "LaunchAgents", `${label}.plist`);
  const appPath = resolveAppPath(text(options.app));

  existingMauBundle(appPath);
  spawnSync("/usr/bin/osascript", ["-e", `tell application id "${bundleId}" to quit`], { stdio: "ignore" });
  launchctl("bootout", `gui/${uid()}/${label}`);

  let plistRemoved = false;
  if (existsSync(plistPath)) {
    if (mode === "native") {
      const args: string[] = JSON.parse(execFileSync("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plistPath], { encoding: "utf8" }));
      const index = args.indexOf("--dir"), dir = args[index + 1];
      if (readAgentState(label).pid) return fail("launch_agent_stop_failed");
      if (index >= 0 && dir) await (await import("./native-config.js")).stopRemainingHosts(dir);
    }
    rmSync(plistPath, { force: true });
    plistRemoved = true;
  }
  let appRemoved = false;
  if (existingMauBundle(appPath)) {
    rmSync(appPath, { recursive: true, force: true });
    appRemoved = true;
  }
  return { app: appPath, appRemoved, launchAgent: label, plist: plistPath, plistRemoved, stateKept: true };
}

export const macosCommands: Command[] = [
  {
    path: ["macos", "install"],
    summary: "Build and install the native macOS Mau.app desktop wrapper and configure its background LaunchAgent.",
    options: {
      app: { type: "string", value: "PATH", help: `Install destination (default: ${DEFAULT_APP}).` },
      mode: { type: "string", value: "native|docker", help: "Local execution mode for the LaunchAgent (default: native)." },
      port: { type: "string", value: "PORT", help: "Local port on 127.0.0.1 (default: 8790)." },
      dir: { type: "string", value: "DIR", help: "Private local Mau directory (default: ~/.config/mau/native or local)." },
      workspace: { type: "string", value: "DIR", help: "Native mode: default workspace directory for partners." },
      "host-config": { type: "string", value: "FILE", help: "Native mode: import Agent Host runtimes from this JSON file." },
      "no-agent": { type: "boolean", help: "Install Mau.app only without creating or starting a LaunchAgent." },
      open: { type: "boolean", help: "Open Mau.app once installation finishes." },
    },
    run: installMacApp,
  },
  {
    path: ["macos", "open"],
    summary: "Open the installed macOS Mau.app desktop window.",
    options: {
      app: { type: "string", value: "PATH", help: `Path to Mau.app (default: ${DEFAULT_APP}).` },
    },
    run: openMacApp,
  },
  {
    path: ["macos", "status"],
    summary: "Show installation status of Mau.app, its LaunchAgent, and local service reachability.",
    options: {
      app: { type: "string", value: "PATH", help: `Path to Mau.app (default: ${DEFAULT_APP}).` },
      mode: { type: "string", value: "native|docker", help: "LaunchAgent mode to inspect (default: native)." },
      port: { type: "string", value: "PORT", help: "Local port to probe (default: from session.json or 8790)." },
    },
    run: statusMacApp,
  },
  {
    path: ["macos", "restart"],
    summary: "Restart the macOS LaunchAgent and verify readiness. Native mode retains active Hosts. Requests from an agent wait for its reply.",
    options: {
      mode: { type: "string", value: "native|docker", help: "LaunchAgent mode to restart (default: native)." },
      port: { type: "string", value: "PORT", help: "Local port to wait for (default: 8790)." },
    },
    run: restartMacAgent,
  },
  {
    path: ["macos", "uninstall"],
    summary: "Stop and remove the Mau macOS LaunchAgent and Mau.app (keeps ~/.config/mau sessions and workspaces).",
    options: {
      app: { type: "string", value: "PATH", help: `Path to Mau.app (default: ${DEFAULT_APP}).` },
      mode: { type: "string", value: "native|docker", help: "LaunchAgent mode to remove (default: native)." },
      ...yes,
    },
    run: uninstallMacApp,
  },
];
