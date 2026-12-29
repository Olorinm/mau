import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { ConnectedApps } from "./connected-apps.js";
import type { SandboxFiles } from "./browser-relay.js";

/**
 * How an Agent learns the connectors of its environment, the same on every kernel.
 *
 * The connectors' official skills (`agent-browser`, `lark-*`, `gws-*`) are installed by the environment's own
 * installer into each kernel's skill directory, for the groups the environment's connections cover. The official CLIs
 * they describe (`gws`, `lark-cli`, `agent-browser`) are shell commands that relay to the connector through Agent
 * Host, which finds the running session the shell belongs to. Mau writes no guide of its own and puts none in a tool:
 * a kernel reads its skills where it always does. Credentials and approvals stay with Mau and the connector service.
 */
const RELAY_CLIENT = "/opt/agent-host/node_modules/@olorinm/agent-host/dist/service/relay-cli.js";
const MARKER = "Installed by Mau";
const connectorClient = () => readFileSync(new URL("./connector-cli.cjs", import.meta.url), "utf8").replace(/^#!.*\n/, "");
const COMMANDS = ["gws", "lark-cli", "agent-browser", "mau-mail"];
/** Installed in every environment: it also opens the pages the environment serves, which needs no connection. */
const ALWAYS = ["agent-browser"];

/**
 * `agent-browser` in the sandbox. Like agent-host-relay it forwards the shell command's arguments to the connector
 * through Agent Host's /v1/relay, retrying a command the connector classifies as a write on the write tool, which
 * asks the owner. It also passes its directory, so upload paths resolve as in a shell, and prints saved file paths.
 *
 * The owner's browser runs outside the environment and cannot reach what the environment serves. A page of the
 * environment itself (localhost) therefore goes to the unmodified agent-browser CLI the environment's start script
 * installs with its own Chromium, with the same arguments: the command that opens a page decides by its address, and
 * the commands after it follow until another page has opened. That browser needs no connection and no relay, so the
 * command is installed in every environment, whatever the kernel and whether or not a browser is connected.
 */
export const BROWSER_CLIENT = `#!/usr/bin/env node
// ${MARKER}: agent-browser for pages of this environment (its own browser) and for other sites (the owner's remote browser, through Agent Host's relay).
"use strict";
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const fail = (message, code = 2) => { process.stderr.write(message + "\\n"); process.exit(code); };
const url = process.env.AGENT_HOST_RELAY_URL || "http://127.0.0.1:37420";
// Pages this environment serves open in the environment's own browser: the official CLI, installed by its start script.
const LOCAL = process.env.MAU_LOCAL_BROWSER || "/opt/local-browser/agent-browser";
// Relay identities are defined by the installed Host, shared with lark-cli and gws.
const hostRequire = require("node:module").createRequire(${JSON.stringify(RELAY_CLIENT)});
let identity;
try {
  const { relayIdentity } = hostRequire("@olorinm/agent-host/relay-session");
  identity = relayIdentity(process.env);
} catch (error) {
  if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code)) fail(error.message);
}
const args = process.argv.slice(2);
const valueFlags = new Set("--session --namespace --idle-timeout --headers --executable-path --extension --init-script --enable --cdp --cdp-headers --profile --state --proxy --proxy-bypass --args --user-agent -p --provider --ca-cert --device --session-name --color-scheme --download-path --max-output --allowed-domains --action-policy --confirm-actions --engine --input-mode --screenshot-dir --screenshot-quality --screenshot-format --model --config --restore-check-url --restore-check-text --restore-check-fn".split(" "));
const words = [];
let label = process.env.AGENT_BROWSER_SESSION || "";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (valueFlags.has(arg)) { const value = args[++i]; if (arg === "--session") label = value || ""; }
  else if (!arg.startsWith("-")) words.push(arg);
}
const key = identity ? [identity.kernel || "codex", identity.threadId, label] : ["local", label];
const session = "mau-" + require("node:crypto").createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32);
const mark = path.join(os.homedir(), ".agent-browser", "local-" + session);
function served(value) {
  try {
    const target = new URL(/^[a-z][a-z0-9+.-]*:\\/\\//i.test(value) ? value : "http://" + value), host = target.hostname.toLowerCase();
    return /^https?:$/.test(target.protocol) && (host === "localhost" || host.endsWith(".localhost") || (require("node:net").isIPv4(host) && host.startsWith("127.")) || host === "[::1]" || host === "0.0.0.0");
  } catch { return false; }
}
function opened() {
  return ["open", "goto", "navigate"].includes(words[0]) ? words[1] : words[0] === "tab" && words[1] === "new" ? words[2] : undefined;
}
/** Where the commands that name no page go from now on. Only a page that did open moves them. */
function remember(local) {
  try {
    if (local) { fs.mkdirSync(path.dirname(mark), { recursive: true }); try { fs.writeFileSync(mark, "", { flag: "wx" }); } catch (error) { if (error.code !== "EEXIST") throw error; } } else fs.rmSync(mark, { force: true });
  } catch (error) { fail("Could not save browser selection: " + error.message, 1); }
}
function runHere(args, target) {
  if (!fs.existsSync(LOCAL)) fail("The browser for pages of this environment is not installed here. It is installed in the background after the environment's first start; try again in a few minutes.", 75);
  const run = require("node:child_process").spawnSync(LOCAL, args, { stdio: "inherit", env: { ...process.env, AGENT_BROWSER_SESSION: session } });
  if (run.error) fail(run.error.message, 1);
  if (run.status === 0 && target !== undefined) remember(true);
  if (run.status === 0 && words[0] === "close") remember(false);
  process.exit(run.status === null ? 1 : run.status);
}
async function relay(input) {
  const response = await fetch(new URL("/v1/relay", url), { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...identity, tool: "connected_apps", input }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) fail("relay refused: " + (body.error || response.status));
  const text = body.result?.contentItems?.map(item => item.text ?? "").join("") ?? "";
  let value = text;
  try { value = JSON.parse(text); } catch { /* Some hosts return plain text. */ }
  // Connector refusals carry the write-tool redirect or the native command's stderr.
  if (!body.result?.success && !(input.action === "call" && value?.status === "failed"))
    fail(text || "connector call failed", 1);
  return value;
}
async function main() {
  if (!args.length) fail("usage: agent-browser <command> [args...]; start with: agent-browser skills get core");
  const target = opened();
  if (words[0] === "skills" || args.includes("--help") || args.includes("--version")) runHere(args);
  if (target === undefined ? fs.existsSync(mark) : served(target)) runHere(args, target);
  const LOCAL_HINT = " A page this environment serves opens here without it: agent-browser open http://localhost:PORT";
  if (!identity) fail("Other sites open in the owner's browser in Mau, which this shell does not reach: use the connected_apps tool for them." + LOCAL_HINT);
  const catalog = JSON.stringify(await relay({ action: "tools" }));
  const names = [...new Set([...catalog.matchAll(/"name":"([A-Za-z0-9_-]+__agent_browser)_read"/g)].map((match) => match[1]))];
  if (!names.length) fail("No browser for other sites is connected for this Agent. Ask the owner to connect a browser in Mau." + LOCAL_HINT);
  if (names.length > 1) fail("agent-browser has several browser connections (" + names.join(", ") + "); this command supports one.");
  const call = (mode) => relay({ action: "call", name: names[0] + "_" + mode, arguments: { args, cwd: process.cwd() } });
  let outcome = await call("read");
  // upload is a write: the connector refuses it on the read tool and the owner approves it on the write tool.
  if (outcome?.status === "failed" && outcome.error === "agent_browser_command_requires_write_tool") outcome = await call("write");
  if (typeof outcome === "string") { if (target !== undefined) remember(false); process.stdout.write(outcome.endsWith("\\n") ? outcome : outcome + "\\n"); return; }
  if (outcome && outcome.status && outcome.status !== "completed") {
    const detail = outcome.detail && typeof outcome.detail === "object" ? outcome.detail : undefined;
    if (detail && typeof detail.output === "string") process.stderr.write(detail.output + "\\n");
    else process.stderr.write((outcome.error || outcome.status) + (outcome.detail ? " " + JSON.stringify(outcome.detail) : "") + "\\n");
    process.exitCode = detail && Number.isInteger(detail.exitCode) && detail.exitCode > 0 ? detail.exitCode : 1;
    return;
  }
  if (target !== undefined) remember(false);
  const result = (outcome && outcome.result) || outcome || {};
  const output = typeof result.output === "string" ? result.output : JSON.stringify(result, null, 2);
  if (output) process.stdout.write(output.endsWith("\\n") ? output : output + "\\n");
  for (const file of Array.isArray(result.files) ? result.files : []) process.stdout.write("saved: " + file.path + "\\n");
}
main().catch((error) => fail(error instanceof Error ? error.message : String(error), 1));
`;

interface ConnectionSummary { id: string; kind: string; settings?: Record<string, unknown> }

/**
 * The official skill groups this environment's connections make useful, by the bundle's naming: `lark` covers
 * `lark-*`, `gws` covers `gws-*`, and `agent-browser` needs no connection because it also opens the pages the
 * environment serves itself.
 */
function officialGroups(connections: ConnectionSummary[]) {
  const groups = new Set(["agent-browser"]);
  for (const connection of connections) {
    if (connection.kind === "feishu") groups.add("lark");
    if (connection.kind === "google") groups.add("gws");
    if (connection.kind === "mail") groups.add("mail");
  }
  return [...groups].sort();
}

const OFFICIAL_INSTALL = 'store=/opt/agent-environment-skills; digest=$(cat "$store/digest" 2>/dev/null) || exit 0; ' +
  '[ -f "$store/$digest/install.sh" ] || exit 0; ' +
  'runuser -u user -- sh "$store/$digest/install.sh" /home/user "$digest" --prune --only "$@" && echo installed';

/**
 * Runs inside the environment and keeps the connector commands in `binDirectory`: each wanted command is there, and
 * one Mau installed earlier that is no longer wanted is removed. A file without Mau's marker (the owner's own CLI of
 * the same name) is never touched. A command of `plan.always` needs no relay client and no connection.
 */
const installer = `
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const plan = JSON.parse(Buffer.from(process.argv.slice(1).join(""), "base64").toString("utf8"));
const marker = ${JSON.stringify(MARKER)};
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
const safeName = (name) => typeof name === "string" && name.length > 0 && name !== "." && name !== ".." && !/[\\\\/\\0]/.test(name);
const readNoFollow = (file) => {
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw new Error("not_a_regular_file");
    return fs.readFileSync(fd, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
};
const writeAtomic = (file, content, mode) => {
  const tmp = file + ".mau-" + crypto.randomBytes(8).toString("hex");
  let fd;
  try {
    fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, mode);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
};
const result = { commands: [], removed: [] };
if (!fs.lstatSync(plan.binDirectory).isDirectory()) throw new Error("bin_directory_invalid");
const relay = plan.relayClient, available = fs.existsSync(relay);
for (const command of plan.known) {
  if (!safeName(command)) throw new Error("command_name_invalid");
  const file = path.join(plan.binDirectory, command), existing = readNoFollow(file);
  const managed = existing !== undefined && existing.includes(marker);
  if (plan.always.includes(command) || (plan.commands.includes(command) && available)) {
    if (existing !== undefined && !managed) { result.commands.push(command + ":kept-unmanaged"); continue; }
    const script = plan.clients[command] ?? "#!/usr/bin/env node\\n// " + marker + "\\nprocess.env.AGENT_HOST_RELAY_CLIENT = " + JSON.stringify(relay) + ";\\n" + plan.clients.connector;
    if (existing !== script) writeAtomic(file, script, 0o755);
    result.commands.push(command);
  } else if (managed) { fs.unlinkSync(file); result.removed.push(command); }
}
if (!available) result.relay = "relay_client_missing";
console.log(JSON.stringify(result));
`;

export class AgentSkills {
  private readonly synced = new Map<string, string>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly remoteGroups = new Map<string, { assignments: string; at: number; groups: string[] }>();
  constructor(private readonly apps: ConnectedApps, private readonly connections?: (owner?: string) => ConnectionSummary[],
    private readonly remoteConnections?: (owner: string) => Promise<ConnectionSummary[]>) {}
  /**
   * Bring the skills and commands of an environment up to date. `holder` has the environment; everyone in it shares
   * the same files, so updates are serialized and assignments are read only after earlier work finishes.
   */
  async install(holder: string, owner: string, binding: string, files: () => Promise<SandboxFiles>, revision = "") {
    const previous = this.pending.get(binding);
    const installing = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      const groups = await this.groups(holder, owner, binding).catch(() => {
        console.warn(JSON.stringify({ event: "connector_groups_unavailable" }));
      });
      // Preserve the last known plan if the directory is unavailable.
      if (!groups) return;
      await this.official(groups, binding, revision, files).catch((error: unknown) => {
        console.warn(JSON.stringify({ event: "official_skills_install_failed", message: String((error as Error)?.message ?? error) }));
      });
      const commands = COMMANDS.filter(command => groups.includes(command === "lark-cli" ? "lark" : command === "mau-mail" ? "mail" : command));
      return this.run(binding, this.apps.hasService ? commands : [], files, revision);
    });
    this.pending.set(binding, installing);
    try { return await installing; }
    finally { if (this.pending.get(binding) === installing) this.pending.delete(binding); }
  }
  private async externalGroups(owner: string, binding: string, assignments: ReturnType<ConnectedApps["environmentAssignments"]>, ids: Set<string>) {
    const signature = JSON.stringify(assignments), cached = this.remoteGroups.get(binding);
    if (cached?.assignments === signature && Date.now() - cached.at < 60_000) return cached.groups;
    const directory = this.remoteConnections ? await this.remoteConnections(owner)
      : (await Promise.all(assignments.map(({ agentId }) => this.apps.directory(agentId, owner)))).flat();
    const groups = officialGroups(directory.filter(connection => ids.has(connection.id)));
    this.remoteGroups.set(binding, { assignments: signature, at: Date.now(), groups });
    return groups;
  }
  private async groups(holder: string, owner: string, binding: string) {
    const assignments = this.apps.environmentAssignments(holder, owner);
    const ids = new Set(assignments.flatMap(assignment => assignment.connections));
    let groups = ["agent-browser"];
    if (ids.size) groups = this.connections ? officialGroups(this.connections(owner).filter(connection => ids.has(connection.id)))
      : await this.externalGroups(owner, binding, assignments, ids);
    return groups;
  }
  private async official(groups: string[], binding: string, revision: string, files: () => Promise<SandboxFiles>) {
    const key = `official:${binding}`, selection = JSON.stringify([revision, groups]);
    if (this.synced.get(key) === selection) return;
    this.synced.delete(key);
    const run = await (await files()).exec(["sh", "-c", OFFICIAL_INSTALL, "mau-skills", ...groups.filter(group => group !== "mail")]);
    if (run.exitCode !== 0) throw new Error("official_skills_installer_failed");
    // Missing bundles leave no receipt, so a later run retries after provisioning or an upgrade.
    if (run.stdout.trim().split("\n").at(-1) === "installed") {
      this.synced.set(key, selection);
    }
  }
  /** Writes the commands into the environment, once per plan. */
  private async run(binding: string, commands: string[], files: () => Promise<SandboxFiles>, revision: string) {
    const payload = JSON.stringify({ commands, binDirectory: "/usr/local/bin", relayClient: RELAY_CLIENT,
      known: COMMANDS, always: ALWAYS, clients: { "agent-browser": BROWSER_CLIENT, connector: connectorClient() } });
    const digest = createHash("sha256").update(revision).update(payload).digest("hex");
    if (this.synced.get(binding) === digest) return undefined;
    const sandbox = await files(), encoded = Buffer.from(payload, "utf8").toString("base64"), chunks: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += 32_768) chunks.push(encoded.slice(offset, offset + 32_768));
    const run = await sandbox.exec(["node", "-e", installer, "--", ...chunks]);
    if (run.exitCode !== 0) throw new Error("agent_skills_install_failed");
    const result = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
    // Without the relay client the commands are owed: a later run installs them once the Host has it.
    if (!commands.length || !result.relay) this.synced.set(binding, digest);
    return result;
  }
}
