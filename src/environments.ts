import { fileURLToPath } from "node:url";
import { kernelProfile, permissionModes, supportedPermissionModes, type NativePermissionMode } from "./host-permission-profiles.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { constants, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { RouterError as WorkError, ServiceHttp, HttpAgentHost, type ConnectionConfiguration, type ManagedService } from "@agent-router/server";
import type { EnvironmentProvider as ComponentProvider, EnvironmentRef as Ref, ModelCredentialInput } from "@olorinm/agent-environment";
import { findCodex, findTool, isLocalKernel, localKernels } from "./cli/codex.js";
import { DurableStore } from "./store.js";
import { DEFAULT_AGENTS_MD } from "./partner-text.js";
import { privateFile } from "./files.js";
import { prepareSsh, type SshConnection } from "./ssh.js";
import type { SandboxFiles } from "./browser-relay.js";

const key = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const remotePath = z
  .string()
  .refine(
    (p) =>
      p.startsWith("/") &&
      !p.includes("\0") &&
      posix.normalize(p) === p &&
      p !== "/",
    "absolute normalized path required",
  );
const runtimeId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/);
const files = z.array(z.object({ source: z.string().min(1), destination: remotePath }).strict()).max(30).default([]);
// Match the pinned Cloudflare gateway's endpointBase policy when loading a profile.
const gatewayDomains = ["anthropic.com", "openai.com", "chatgpt.com", "googleapis.com", "google.com", "deepseek.com",
  "github.com", "githubusercontent.com", "npmjs.org", "pypi.org", "pythonhosted.org", "debian.org", "windows.net"];
const endpointHostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const endpointPath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const anthropicBaseUrl = z.string().max(512).transform(value => value.replace(/\/+$/, "")).refine(value => {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.port) return false;
  const path = url.pathname === "/" ? "" : url.pathname;
  return value === url.origin + path && url.hostname.length <= 253 && endpointHostname.test(url.hostname) &&
    endpointPath.test(path) && !gatewayDomains.some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));
}, "Use https:// and a lowercase custom domain outside the gateway's reserved domains, with an optional plain path prefix.");
export const environmentOptionsSchema = z
  .object({
    execution: z.literal("native").optional(),
    standby: z.array(z.enum(localKernels)).optional(),
    configFile: z.string().min(1),
    modulePath: z.string().min(1).optional(),
    profiles: z
      .array(
        z
          .object({
            id: key,
            label: z.string().min(1).max(100),
            owners: z.array(z.string().min(1)).min(1),
            provider: z.string().min(1),
            template: z.string().min(1),
            kernel: z.string().min(1).max(48),
            runtimeId,
            /**
             * Kernels a partner in this environment may run on beside `kernel`. Each is another runtime of the same
             * Host with the same working directory; `files` are that kernel's private files, its model credentials.
             */
            otherKernels: z.array(z.object({ kernel: z.string().min(1).max(48), runtimeId, files }).strict()).default([]),
            hostConfigFile: z.string().min(1),
            /** Operator-local Anthropic API key for the model gateway. */
            anthropicCredentialFile: z.string().min(1).optional(),
            /**
             * The operator's own Anthropic-compatible endpoint the key in `anthropicCredentialFile` is for, in place of
             * the official API: `https://host` with an optional path prefix. The gateway sends the key there only.
             */
            anthropicBaseUrl: anthropicBaseUrl.optional(),
            /** Operator-local DeepSeek API key for the model gateway. */
            deepseekCredentialFile: z.string().min(1).optional(),
            /** A scoped GitHub token the operator sends to the egress gateway for HTTPS Git and gh. */
            githubCredentialFile: z.string().min(1).optional(),
            instructions: z.string().max(200_000).optional(),
            directory: remotePath.default("/home/user/.agent-host-service"),
            port: z.number().int().min(1).max(65535).default(37420),
            ssh: z.object({ port: z.number().int().min(1024).max(65535).default(37421) }).strict().optional(),
            lifetimeSeconds: z.number().int().min(600).max(86400).default(86400),
            onTimeout: z.enum(["kill", "pause"]).default("pause"),
            idlePauseSeconds: z.number().int().min(600).max(2_592_000).optional(),
            /**
             * The model accounts the provider holds the environment to, per model service. Omitted: the ChatGPT account
             * of the Codex sign-in file among `files`, when there is one. `false`: none.
             */
            modelAccounts: z.union([z.literal(false), z.object({ openai: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1).max(8) }).strict()]).optional(),
            /**
             * Variables every environment of the profile is created with, for example the proxy its network needs.
             * Not for secrets: a provider may show them. An environment keeps the ones it was created with.
             */
            env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,255}$/), z.string().max(8192).regex(/^[^\0]*$/))
              .refine((value) => Object.keys(value).length <= 64).optional(),
            files,
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict()
  .refine(options => options.execution === "native" || options.profiles.every(p => p.otherKernels.length <= 4),
    "A sandbox profile can offer up to four additional kernels.");
type Profile = z.infer<typeof environmentOptionsSchema>["profiles"][number];
export type EnvironmentProvider = Pick<ComponentProvider,
  "closeWorkloads" | "create" | "list" | "info" | "resume" | "pause" | "destroy" | "setTimeout" | "httpEndpoint" | "exec" | "readFile" | "writeFile" |
  "putModelCredential" | "getModelCredential" | "prepareCodexAuth">;
export interface Environments {
  provider(id: string): EnvironmentProvider;
}
type Phase =
  | "creating"
  | "starting"
  | "ready"
  | "pausing"
  | "paused"
  | "sleeping"
  | "resuming"
  | "deleting"
  | "deleted"
  | "needs_action";
interface Binding {
  agentId: string;
  operationId: string;
  profileId: string;
  profileHash: string;
  /** Selected base runtime. Does not change the provisioning profile or its hash. */
  runtimeId?: string;
  provider: string;
  phase: Phase;
  ref?: Ref;
  error?: string;
  updatedAt: string;
  /** Clear the previous operator key selection when the profile removes its last key. */
  managedProfileKeys?: boolean;
  /** An interrupted configuration write still requires a restart before use. */
  hostRestartPending?: boolean;
  previous?: Binding;
}
/** A partner that runs in another partner's environment instead of having its own; stored under its own Agent ID. */
interface SharedBinding {
  agentId: string;
  /** The partner whose environment, Host and working directory this one uses. */
  sharedFrom: string;
  /** That environment's operation, which is also this partner's Host binding in Router. */
  operationId: string;
  createdAt: string;
  /** The runtime the partner runs on, when it is not the environment's main one. */
  runtimeId?: string;
}
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const readyManifest = (config: string, token: string) =>
  JSON.stringify({ version: 1, configSha256: hash(config), tokenSha256: hash(token) });
const collection = "environments", shared = "shared_environments", duties = "agent_duties", permissions = "agent_permissions";
export const permissionModeSchema = z.enum(["default", ...permissionModes]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;
type PermissionPreference = { mode: PermissionMode; revision?: string };
type HostRuntimeEntry = {
  id: string; kernel: string; cwd?: string; args?: string[]; command?: string; env?: Record<string, string>;
  allowedSettings?: Record<string, { values: unknown[]; description?: string }>;
  permissionModes?: NativePermissionMode[];
  [key: string]: unknown;
};
function configurePermissionModes(runtime: HostRuntimeEntry) {
  const selected = runtime.permissionModes;
  runtime.permissionModes = supportedPermissionModes(runtime).filter(mode => !selected || selected.includes(mode));
}
type NativeHost = { stateDirectory?: string; interactionTimeoutMs?: number; runtimes: HostRuntimeEntry[];
  sessionRelayTools?: string[]; relayCommands?: Array<{ name: string; client: string }> };
/** Keep the local shell's installed commands. Refresh the product client path after upgrades. */
function nativeRelays(host: NativeHost) {
  host.sessionRelayTools = [...new Set([...(host.sessionRelayTools ?? []), "connected_apps"])];
  host.relayCommands = [{ name: "mau-mail", client: fileURLToPath(new URL("./connector-cli.cjs", import.meta.url)) }];
}
function mergeNativeHost(current: NativeHost, master: NativeHost): NativeHost {
  const { stateDirectory: _state, runtimes, ...settings } = master;
  const host = { ...current, ...settings, runtimes: current.runtimes.map(runtime => {
    const shared = runtimes.find(r => r.id === runtime.id && r.kernel === runtime.kernel);
    if (!shared) return runtime;
    const { cwd: _cwd, ...fields } = shared;
    return { ...runtime, ...fields, ...(fields.env ? { env: { ...runtime.env, ...fields.env } } : {}) };
  }) };
  nativeRelays(host);
  delete host.interactionTimeoutMs;
  for (const runtime of host.runtimes) configurePermissionModes(runtime);
  return host;
}
/** One line of plain text saying what a partner is responsible for. */
export const dutySchema = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u);
/**
 * The fixed instructions of a partner in a shared environment: the environment profile's, then who this partner is.
 * The Host receives the current role on each turn.
 */
export const sharedInstructions = (profile: string, name: string, duty?: string) =>
  [...(profile ? [profile] : []), `## Partner identity\n\nName: ${name}\n${duty ? `Duty: ${duty}\n` : ""}\n` +
    "This identity takes precedence over other names and roles in the workspace."].join("\n\n");
// Only what identifies the created environment and its Host endpoint. Labels, owners,
// instructions, lifetime and bootstrap sources may change without stranding existing Agents.
const profileHash = (p: Profile) =>
  hash(
    JSON.stringify([p.provider, p.template, p.kernel, p.runtimeId, p.directory, p.port]),
  );
/** Every kernel of a profile with its runtime, the main one first. */
const runtimes = (p: Profile) => [{ runtimeId: p.runtimeId, kernel: p.kernel }, ...p.otherKernels.map(({ kernel, runtimeId }) => ({ runtimeId, kernel: kernel as string }))];
/** Every profile can reach the same model services. Credentials and account bindings belong to the profile. */
const admitted = (p: Profile, managed?: GatewayCredentials) => {
  const accounts = modelAccounts(p);
  const codex = managed?.codex, gemini = managed?.gemini, anthropic = managed?.anthropic, deepseek = managed?.deepseek, github = managed?.github;
  return {
    ...(accounts ? { modelAccounts: accounts } : {}),
    ...(codex || gemini || anthropic || deepseek || github ? { modelCredentials: { ...(codex ? { openai: codex.credentialId } : {}),
      ...(gemini ? { google: gemini.credentialId } : {}), ...(anthropic ? { anthropic } : {}), ...(deepseek ? { deepseek } : {}), ...(github ? { github } : {}) } } : {}),
    ...(codex ? { codexAuthUsers: codex.users } : {}),
  };
};
/** What the provider is asked to create for one operation of a profile. */
const creation = (p: Profile, operationId: string, managed?: GatewayCredentials) => ({ template: p.template, timeoutSeconds: p.lifetimeSeconds, onTimeout: p.onTimeout,
  metadata: { "mau-operation": operationId }, ...(p.env ? { env: p.env } : {}), ...admitted(p, managed) });
/** The private files of a profile: its own, then those of its other kernels. */
const privateFiles = (p: Profile) => [...p.files, ...p.otherKernels.flatMap((kernel) => kernel.files)];
/**
 * Extracts a Codex `auth.json` into a gateway-managed OpenAI credential so real tokens never enter the sandbox.
 * Returns `undefined` when the file is not a recognizable Codex sign-in.
 */
function parseCodexAuthForGateway(content: string): ModelCredentialInput | undefined {
  try {
    const auth = JSON.parse(content) as {
      auth_mode?: unknown;
      OPENAI_API_KEY?: unknown;
      tokens?: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown; account_id?: unknown };
    };
    const jwtClaims = (token: unknown): Record<string, unknown> | undefined => {
      try {
        const parsed = JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString("utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      } catch { return undefined; }
    };
    const accessToken = typeof auth.tokens?.access_token === "string" && auth.tokens.access_token.trim() ? auth.tokens.access_token.trim() : undefined;
    if (accessToken && (auth.auth_mode === undefined || auth.auth_mode === "chatgpt")) {
      const accountId = codexAccount(content);
      if (!accountId) return undefined;
      const accessClaims = jwtClaims(accessToken);
      const refreshToken = typeof auth.tokens?.refresh_token === "string" && auth.tokens.refresh_token.trim() ? auth.tokens.refresh_token.trim() : undefined;
      const clientId = typeof accessClaims?.client_id === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(accessClaims.client_id) ? accessClaims.client_id : undefined;
      return { service: "openai", mode: "chatgpt", accessToken, accountId,
        ...(refreshToken ? { refreshToken } : {}), ...(clientId ? { clientId } : {}) };
    }
    const apiKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim() ? auth.OPENAI_API_KEY.trim() : undefined;
    if (apiKey && (auth.auth_mode === undefined || auth.auth_mode === "apikey")) {
      return { service: "openai", mode: "api_key", apiKey };
    }
    return undefined;
  } catch { return undefined; }
}
interface GatewayCodexCredential {
  credentialId: string;
  users: string[];
  destinations: Set<string>;
}
async function syncGatewayCodexCredential(provider: EnvironmentProvider, profile: Profile): Promise<GatewayCodexCredential | undefined> {
  if (!provider.putModelCredential) return undefined;
  const allFiles = privateFiles(profile);
  const files = allFiles.filter(file => posix.basename(file.destination) === "auth.json");
  if (!files.length) return undefined;
  if (!provider.getModelCredential || !provider.prepareCodexAuth) throw new WorkError("managed_codex_provider_incomplete", 409);
  const source = files[0]!.source;
  const destinations = new Set(files.map(file => file.destination));
  if (files.some(file => file.source !== source) || allFiles.some(file => file.source === source && !destinations.has(file.destination)))
    throw new WorkError("ambiguous_codex_credential_source", 409);
  const users = files.map(file => {
    const user = /^\/home\/([a-z_][a-z0-9_-]{0,31})\/\.codex\/auth\.json$/.exec(file.destination)?.[1];
    if (!user || user === "root") throw new WorkError("unsupported_managed_codex_home", 409);
    return user;
  });
  const input = parseCodexAuthForGateway(readFileSync(source, "utf8"));
  if (!input) throw new WorkError("invalid_managed_codex_credential", 409);
  // Profiles pointing to the same operator login share its one refresh-token chain.
  const credentialId = "codex-" + hash(source);
  const saved = await provider.getModelCredential(credentialId) ??
    await provider.putModelCredential(credentialId, input, { ifAbsent: true });
  if (saved.id !== credentialId || saved.service !== "openai" || saved.mode !== input.mode ||
      (input.mode === "chatgpt" && saved.accountId !== input.accountId))
    throw new WorkError("managed_codex_credential_mismatch", 409);
  return { credentialId, users: [...new Set(users)].sort(), destinations };
}
/** Where a profile's files put the Gemini API key that Antigravity (`agy`) is started with. */
const geminiKeyFile = (destination: string) => destination.endsWith("/.gemini/api-key");
/** What the sandbox gets in place of a gateway-held Gemini API key: Antigravity only needs the variable not to be empty. */
const GEMINI_KEY_PLACEHOLDER = "gateway-managed\n";
interface GatewayGeminiCredential {
  credentialId: string;
  destinations: Set<string>;
}
/**
 * Hands the Gemini API key among a profile's files to the provider's gateway, so the sandbox gets a placeholder and
 * the key is added to its requests outside it. `undefined` when the provider holds no credentials or the profile has
 * no such file: the file is then uploaded as it is.
 */
async function syncGatewayGeminiCredential(provider: EnvironmentProvider, profile: Profile): Promise<GatewayGeminiCredential | undefined> {
  if (!provider.putModelCredential) return undefined;
  const allFiles = privateFiles(profile);
  const files = allFiles.filter(file => geminiKeyFile(file.destination));
  if (!files.length) return undefined;
  const source = files[0]!.source;
  const destinations = new Set(files.map(file => file.destination));
  // An environment has one Google credential, and the key may not reach the sandbox under another name.
  if (files.some(file => file.source !== source) || allFiles.some(file => file.source === source && !destinations.has(file.destination)))
    throw new WorkError("ambiguous_gemini_credential_source", 409);
  const apiKey = readFileSync(source, "utf8").trim();
  if (!/^[^\s\x00-\x1f\x7f]{1,4096}$/.test(apiKey)) throw new WorkError("invalid_managed_gemini_credential", 409);
  // Profiles pointing to the same key file share one credential. Unlike a Codex sign-in, which the gateway renews
  // and Mau therefore never overwrites, an API key only changes in this file: it is stored again on every create and
  // resume, so a rotated key takes effect at the gateway at once, for environments that are running too.
  const credentialId = "gemini-" + hash(source);
  const saved = await provider.putModelCredential(credentialId, { service: "google", mode: "api_key", apiKey });
  if (saved.id !== credentialId || saved.service !== "google" || saved.mode !== "api_key")
    throw new WorkError("managed_gemini_credential_mismatch", 409);
  return { credentialId, destinations };
}
/** The model credentials of a profile that the provider's gateway holds in place of the sandbox. */
interface GatewayCredentials {
  codex?: GatewayCodexCredential;
  gemini?: GatewayGeminiCredential;
  deepseek?: string;
  github?: string;
  anthropic?: string;
}
async function syncOperatorKey(provider: EnvironmentProvider, profile: Profile, service: "github" | "deepseek" | "anthropic", source?: string) {
  if (!source) return undefined;
  if (!provider.putModelCredential) throw new WorkError(`managed_${service}_provider_required`, 409);
  const path = realpathSync(source);
  if (privateFiles(profile).some(file => realpathSync(file.source) === path))
    throw new WorkError(`ambiguous_${service}_credential_source`, 409);
  const secret = readFileSync(path, "utf8").trim();
  if (!/^[!-~]{1,4096}$/.test(secret)) throw new WorkError(`invalid_managed_${service}_credential`, 409);
  // A key for the operator's own endpoint is another credential than the same file sent to the official API.
  const endpoint = service === "anthropic" ? profile.anthropicBaseUrl : undefined;
  const id = service + "-" + hash(endpoint ? source + "\n" + endpoint : source);
  const input: ModelCredentialInput = service === "github" ? { service, mode: "token", accessToken: secret }
    : service === "anthropic" ? { service, mode: "api_key", apiKey: secret, ...(endpoint ? { baseUrl: endpoint } : {}) }
    : { service, mode: "api_key", apiKey: secret };
  const saved = await provider.putModelCredential(id, input);
  if (saved.id !== id || saved.service !== service || saved.mode !== input.mode)
    throw new WorkError(`managed_${service}_credential_mismatch`, 409);
  return id;
}
async function syncGatewayCredentials(provider: EnvironmentProvider, profile: Profile): Promise<GatewayCredentials> {
  const paths = [profile.githubCredentialFile, profile.deepseekCredentialFile, profile.anthropicCredentialFile]
    .flatMap(file => file ? [realpathSync(file)] : []);
  if (new Set(paths).size !== paths.length) throw new WorkError("ambiguous_gateway_credential_source", 409);
  const anthropic = await syncOperatorKey(provider, profile, "anthropic", profile.anthropicCredentialFile);
  const github = await syncOperatorKey(provider, profile, "github", profile.githubCredentialFile);
  const deepseek = await syncOperatorKey(provider, profile, "deepseek", profile.deepseekCredentialFile);
  const codex = await syncGatewayCodexCredential(provider, profile), gemini = await syncGatewayGeminiCredential(provider, profile);
  return { ...(codex ? { codex } : {}), ...(gemini ? { gemini } : {}), ...(anthropic ? { anthropic } : {}), ...(deepseek ? { deepseek } : {}), ...(github ? { github } : {}) };
}
/**
 * The ChatGPT account of a Codex sign-in file (`auth.json`): the one its access token names, which is what the
 * provider compares, else the ID token's, else the recorded one. None for a file that signs in with an API key.
 */
export function codexAccount(content: string): string | undefined {
  try {
    const auth = JSON.parse(content) as { auth_mode?: unknown; tokens?: { access_token?: unknown; id_token?: unknown; account_id?: unknown } };
    if (auth.auth_mode !== undefined && auth.auth_mode !== "chatgpt") return undefined;
    const claim = (token: unknown) => {
      try { return (JSON.parse(Buffer.from(String(token).split(".")[1] ?? "", "base64url").toString()) as Record<string, { chatgpt_account_id?: unknown } | undefined>)["https://api.openai.com/auth"]?.chatgpt_account_id; }
      catch { return undefined; }
    };
    const account = [claim(auth.tokens?.access_token), claim(auth.tokens?.id_token), auth.tokens?.account_id].find((value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value));
    return account as string | undefined;
  } catch { return undefined; }
}
/**
 * The model accounts the provider is to hold a profile's environments to, sent with every create and resume so an
 * environment created before this was known gets it at its next start. A guest that is talked into it could
 * otherwise send the owner's data to the same model provider under someone else's sign-in.
 */
const modelAccounts = (p: Profile) => {
  if (p.modelAccounts !== undefined) return p.modelAccounts || undefined;
  const accounts = privateFiles(p).filter((file) => file.destination.endsWith("/.codex/auth.json")).flatMap((file) => {
    try { return [codexAccount(readFileSync(file.source, "utf8"))]; } catch { return []; }
  }).filter((account) => account !== undefined);
  return accounts.length ? { openai: [...new Set(accounts)] } : undefined;
};
// One failed renewal request is not evidence the environment stopped. Three 30-second
// attempts stay well inside the shortest 600-second lifetime.
const renewalAttempts = 3;
// Operator diagnostics for errors that are not product error codes: message and name only.
const logUnexpected = (event: string, agentId: string, error: unknown) =>
  process.stderr.write(JSON.stringify({ event, agentId, name: error instanceof Error ? error.name : typeof error,
    message: error instanceof Error ? error.message : String(error) }) + "\n");

/** Product-owned provisioning journal; the external module alone operates cloud resources. */
export class EnvironmentManager {
  private readonly permissionChanges = new Map<string, { agentId: string; previous: PermissionMode }>();
  private readonly sshActive = new Map<string, number>();
  private readonly sshPreparing = new Map<string, Promise<unknown>>();
  readonly options: z.infer<typeof environmentOptionsSchema>;
  private readonly store: DurableStore;
  private readonly jobs = new Map<
    string,
    // `retirement` is an operation that ends or switches the environment; nothing may start sharing it meanwhile.
    { kind: "operation" | "upkeep" | "retirement"; promise: Promise<void> }
  >();
  private readonly renewalFailures = new Map<string, number>();
  // Last Host request per environment, kept under the Agent that has it, whichever partner made the request.
  // In memory: a restart only restarts the idle window.
  private readonly activity = new Map<string, number>();
  private readonly lease = randomUUID();
  private timer: ReturnType<typeof setInterval> | undefined;
  private manager: Promise<Environments> | undefined;
  private closed = false;
  private readonly controller = new AbortController();
  constructor(
    private readonly configuration: ConnectionConfiguration,
    private readonly service: ManagedService,
    options: z.infer<typeof environmentOptionsSchema>,
    base: string,
    readonly directory: string,
    private readonly load?: () => Promise<Environments>,
  ) {
    this.options = structuredClone(options);
    this.options.configFile = resolve(base, options.configFile);
    if (options.modulePath)
      this.options.modulePath = resolve(base, options.modulePath);
    if (
      new Set(options.profiles.map((p) => p.id)).size !==
      options.profiles.length
    )
      throw new Error("duplicate_environment_profile");
    for (const p of this.options.profiles) {
      if (options.execution === "native" && (p.provider !== "native" || p.ssh || p.port !== 37420 || privateFiles(p).length))
        throw new Error("invalid_native_environment_profile");
      if (p.ssh?.port === p.port) throw new Error("ssh_port_conflicts_with_host");
      if (p.anthropicBaseUrl && !p.anthropicCredentialFile) throw new Error("anthropic_endpoint_requires_credential");
      if (new Set(runtimes(p).map((r) => r.kernel)).size !== runtimes(p).length || new Set(runtimes(p).map((r) => r.runtimeId)).size !== runtimes(p).length)
        throw new Error("duplicate_environment_kernel");
      p.hostConfigFile = resolve(base, p.hostConfigFile);
      if (p.deepseekCredentialFile) p.deepseekCredentialFile = resolve(base, p.deepseekCredentialFile);
      if (p.anthropicCredentialFile) p.anthropicCredentialFile = resolve(base, p.anthropicCredentialFile);
      if (p.githubCredentialFile) p.githubCredentialFile = resolve(base, p.githubCredentialFile);
      for (const f of privateFiles(p)) f.source = resolve(base, f.source);
    }
    this.store = new DurableStore(
      join(directory, "environments.sqlite"),
      service.config.serverName,
    );
    try {
      this.store.acquireLease(this.lease);
      if (options.execution === "native") {
        this.normalizeRuntimeIds();
        this.syncNativeHosts();
      }
    } catch (error) {
      this.store.close();
      throw error;
    }
    // Interrupted mutations require explicit reconciliation, never a second create.
    for (const { value } of this.store.entries<Binding>(collection))
      if (
        ["creating", "starting", "pausing", "resuming", "deleting"].includes(
          value.phase,
        )
      )
        this.save({
          ...value,
          phase: "needs_action",
          error: "environment_operation_interrupted",
        });
    // Lease refresh must be shorter than DurableStore's 30-second lease, and registered before maintenance so
    // wake-from-sleep refreshes the lease before upkeep runs.
    this.leaseTimer = setInterval(() => {
      try {
        if (!this.renewLease()) this.abortCoordinator();
      } catch {
        this.abortCoordinator();
      }
    }, 10_000);
    this.leaseTimer.unref();
    this.timer = setInterval(() => void this.maintain(), 30_000);
    this.timer.unref();
  }
  private leaseTimer: ReturnType<typeof setInterval>;
  private abortCoordinator() {
    clearInterval(this.timer);
    clearInterval(this.leaseTimer);
    this.controller.abort();
  }
  /**
   * Renew this coordinator's lease only while it still owns the journal. If the host slept past the 30-second TTL
   * without another coordinator taking over, ownership is unchanged and renewal succeeds; if another coordinator took
   * over (even if its lease later expired), this coordinator stays fenced.
   */
  private renewLease(): boolean {
    return this.store.transaction(() => {
      const lease = this.store.lease.current();
      if (lease?.owner !== this.lease) return false;
      this.store.lease.acquire(this.lease, Date.now());
      return true;
    });
  }
  private assertOpen() {
    if (this.closed || this.controller.signal.aborted)
      throw new WorkError("environment_coordinator_unavailable", 503);
    this.assertLease();
  }
  private assertLease() {
    const lease = this.store.lease.current();
    if (lease?.owner !== this.lease)
      throw new WorkError("environment_coordinator_unavailable", 503);
    if (lease.expires > Date.now()) return;
    try {
      if (this.renewLease()) return;
    } catch {
      /* Fall through to unavailable so callers never mutate without a confirmed lease. */
    }
    throw new WorkError("environment_coordinator_unavailable", 503);
  }
  private save(record: Binding) {
    this.store.transaction(() => {
      this.assertLease();
      this.store.set(collection, record.agentId, {
        ...record,
        updatedAt: new Date().toISOString(),
      });
    });
  }
  private binding(id: string) {
    return this.store.get<Binding>(collection, id);
  }
  private sharedBinding(id: string) {
    return this.store.get<SharedBinding>(shared, id);
  }
  /** The environment a Host binding runs on: the Agent's own, or the one it shares. */
  private bound(agentId: string, operationId: string) {
    const record = this.binding(this.sharedBinding(agentId)?.sharedFrom ?? agentId);
    return record?.operationId === operationId ? record : undefined;
  }
  /** A restore keeps the binding ID but publishes a new ready state, invalidating cached guest installations. */
  skillInstallation(agentId: string, operationId: string) {
    const record = this.bound(agentId, operationId);
    if (record?.phase !== "ready" || this.options.execution === "native") return undefined;
    return { revision: record.updatedAt, bundled: privateFiles(this.profile(record)).some(file =>
      file.destination === "/opt/agent-environment/official-skills.tgz") };
  }
  /** The partners running in this Agent's environment, as far as Router still has them. */
  private sharers(agentId: string) {
    return this.store.entries<SharedBinding>(shared).flatMap(({ value }) => {
      if (value.sharedFrom !== agentId) return [];
      try { return [this.service.agent(value.agentId)]; } catch { return []; }
    });
  }
  /** Destroying or switching an environment would strand the partners that run in it. */
  assertUnshared(agentId: string) {
    const partners = this.sharers(agentId).map(({ id, name }) => ({ id, name }));
    if (partners.length) throw new WorkError("environment_shared_by_partners", 409).with({ partners });
  }
  /** A sharing partner only reads the environment's state; the partner that has the environment operates it. */
  private assertOwnEnvironment(agentId: string) {
    const share = this.sharedBinding(agentId);
    if (!share) return;
    const { id, name } = this.service.agent(share.sharedFrom);
    throw new WorkError("environment_shared_from_partner", 409).with({ partner: { id, name } });
  }
  /**
   * The owner's partner whose own, undeleted environment another partner may run in, on `kernel` when one is named.
   * Sharing does not chain. A kernel beside the main one has to be one the profile offers, and while the environment
   * runs, a runtime its Host has available now.
   */
  async assertShareable(owner: string, agentId: string, kernel?: string, mode?: PermissionMode) {
    const selection = this.shareable(owner, agentId, kernel);
    const { profile, runtime } = selection;
    const record = mode && mode !== "default" ? await this.wakeForPermission(selection.record) : selection.record;
    // A CLI installed after launch may live outside the running Host's PATH.
    // Reconfigure only on selection, and only when the generated files changed.
    if (record.phase === "ready" && record.ref && this.options.execution === "native" &&
      this.options.standby?.some(id => id === runtime.runtimeId)) {
      const provider = await this.provider(record);
      const managed = await syncGatewayCredentials(provider, profile);
      await this.ensureHostConfiguration(owner, record, profile, provider, managed, record.ref.id, true);
    }
    if (mode && mode !== "default") {
      if (record.phase !== "ready") throw new WorkError("environment_not_ready", 409);
      if (!(await this.liveModes(owner, agentId))[runtime.kernel]?.includes(mode))
        throw new WorkError("partner_permission_mode_unavailable", 409);
    }
    if (runtime.runtimeId === profile.runtimeId || record.phase !== "ready") return;
    let available = false;
    try { available = (await this.http(agentId, record.operationId).request("/v1/runtimes/inspect", { body: { runtimeId: runtime.runtimeId } })).available === true; }
    catch { /* A Host that does not have the runtime, or does not answer, cannot run the partner. */ }
    if (!available) throw new WorkError("environment_kernel_not_ready", 409).with({ kernel: runtime.kernel });
  }
  private shareable(owner: string, agentId: string, kernel?: string) {
    this.service.owned(agentId, owner);
    if (this.sharedBinding(agentId)) throw new WorkError("environment_share_chain_not_allowed", 409);
    const record = this.binding(agentId);
    if (!record || record.phase === "deleting" || record.phase === "deleted" || this.jobs.get(agentId)?.kind === "retirement")
      throw new WorkError("environment_share_target_unavailable", 409);
    const profile = this.profile(record), offered = runtimes(profile);
    const runtime = kernel === undefined ? this.runtime(agentId) ?? offered[0]! : offered.find((item) => item.kernel === kernel);
    if (!runtime) throw new WorkError("environment_kernel_not_available", 409).with({ kernels: offered.map((item) => item.kernel) });
    return { record, profile, runtime };
  }
  /** A duty is recorded with the Agent's environment binding and is fixed from then on. */
  private assertDuty(agentId: string, duty: string | undefined) {
    if (duty !== undefined && duty !== this.duty(agentId)) throw new WorkError("agent_duty_immutable", 409);
  }
  duty(agentId: string) {
    return this.store.get<string>(duties, agentId);
  }
  /** The committed runtime determines the selected permission mode. */
  permissionMode(agentId: string): PermissionMode {
    return this.store.get<PermissionPreference>(permissions, agentId)?.mode ?? "default";
  }
  /** The partner whose environment this Agent runs in, when it has none of its own. */
  sharedFrom(agentId: string) {
    return this.sharedBinding(agentId)?.sharedFrom;
  }
  /** The partners that run in this Agent's environment. */
  sharedBy(agentId: string) {
    return this.sharers(agentId).map((agent) => agent.id);
  }
  private nativeProvider: EnvironmentProvider | undefined;
  get supportsHandoff() {
    return this.options.execution === "native" && typeof this.nativeProvider?.closeWorkloads === "function";
  }
  private async provider(record: Binding) {
    this.manager ??= this.load ? this.load() : this.importManager();
    try {
      const provider = (await this.manager).provider(record.provider);
      if (record.provider === "native") this.nativeProvider = provider;
      return provider;
    } catch {
      this.manager = undefined;
      this.nativeProvider = undefined;
      throw new WorkError("environment_provider_unavailable", 503);
    }
  }
  private async importManager(): Promise<Environments> {
    const specifier = this.options.modulePath
      ? pathToFileURL(this.options.modulePath).href
      : "@olorinm/agent-environment";
    const module = await import(specifier);
    if (typeof module.loadConfiguration !== "function")
      throw new Error("invalid_environment_module");
    return module.loadConfiguration(this.options.configFile);
  }
  profiles(owner: string) {
    const profiles = this.options.profiles.filter(p => p.owners.includes(owner) || p.owners.includes("*"));
    if (this.options.execution !== "native" || !this.options.standby?.length) return profiles;
    const missing = new Set<string>(this.options.standby.filter(kernel => !(kernel === "codex" ? findCodex() : findTool(kernel))));
    return profiles.filter(p => !missing.has(p.runtimeId)).map(p => ({
      ...p, otherKernels: p.otherKernels.filter(k => !missing.has(k.runtimeId)),
    }));
  }
  /** Use the packaged Host implementation when planning a new environment. */
  plannedModes(profile: Profile): Record<string, NativePermissionMode[]> {
    try {
      const entries: HostRuntimeEntry[] = JSON.parse(readFileSync(profile.hostConfigFile, "utf8")).runtimes;
      return Object.fromEntries(runtimes(profile).map(({ kernel, runtimeId }) => {
        const entry = entries.find(item => item.id === runtimeId && item.kernel === kernel);
        return [kernel, entry ? supportedPermissionModes(entry) : []];
      }));
    } catch { return {}; }
  }
  /** Running environments advertise the variants their installed Host actually has. */
  async liveModes(owner: string, agentId: string): Promise<Record<string, NativePermissionMode[]>> {
    this.service.owned(agentId, owner);
    const holder = this.sharedBinding(agentId)?.sharedFrom ?? agentId;
    const record = this.binding(holder);
    if (!record) return {};
    if (record.phase === "sleeping") return this.plannedModes(this.profile(record));
    if (record.phase !== "ready") return {};
    const { runtimes: live } = await this.http(holder, record.operationId, false, { activity: false }).request("/v1/runtimes");
    if (!Array.isArray(live)) return {};
    return Object.fromEntries(runtimes(this.profile(record)).map(({ kernel, runtimeId }) => [kernel,
      permissionModes.filter(mode => live.some(runtime => runtime.id === runtimeId && runtime.permissionModes?.includes(mode))),
    ]));
  }
  private profile(record: Binding): Profile {
    const p = this.options.profiles.find((p) => p.id === record.profileId);
    if (!p || profileHash(p) !== record.profileHash)
      throw new WorkError("environment_profile_changed", 409);
    return p;
  }
  /** A sharing partner reads the state of the environment it runs in, with the partner that has it. */
  summary(owner: string, agentId: string) {
    this.service.owned(agentId, owner);
    const share = this.sharedBinding(agentId);
    if (!share) return this.view(this.binding(agentId));
    const record = this.binding(share.sharedFrom);
    return record
      ? {
          operationId: share.operationId,
          profileId: record.profileId,
          state: record.phase,
          busy: this.jobs.has(record.agentId),
          updatedAt: record.updatedAt,
          ...(record.error ? { error: record.error } : {}),
          sharedFrom: share.sharedFrom,
        }
      : null;
  }
  /** Render the same AGENTS.md for the console and the Host. Router may append channel guidance to the
   * configured instructions. Keep that suffix outside the document when refreshing a partner's identity. */
  turnInstructions(agentId: string, base: string, withPartners: boolean) {
    const agent = this.service.agent(agentId);
    if (!withPartners && agent.description === undefined) return base;
    const share = this.sharedBinding(agentId);
    const configured = this.configuration.configuration(agent)?.host?.instructions;
    const original = configured !== undefined && base.startsWith(configured) ? configured : base;
    const suffix = base.slice(original.length);
    const holder = share && this.binding(share.sharedFrom);
    const profile = holder ? this.profile(holder).instructions ?? "" : original;
    const duty = agent.description === undefined ? this.duty(agentId) : agent.description ?? undefined;
    const document = sharedInstructions(profile, agent.name, duty);
    return (withPartners ? DEFAULT_AGENTS_MD + "\n\n" : "") + document + suffix;
  }
  instructions(owner: string, agentId: string, withPartners: boolean) {
    const agent = this.service.owned(agentId, owner);
    const shared = this.sharedBinding(agentId);
    const record = this.binding(shared?.sharedFrom ?? agentId);
    const base = this.configuration.configuration(agent)?.host?.instructions ?? (record && this.profile(record).instructions) ?? "";
    return { text: this.turnInstructions(agentId, base, withPartners && Boolean(record)),
      shared: shared ? "none" as const : "environment_profile" as const };
  }
  private view(record: Binding | undefined) {
    if (!record) return null;
    const sharedBy = this.sharedBy(record.agentId);
    return {
      operationId: record.operationId,
      profileId: record.profileId,
      ...(this.options.execution ? { execution: this.options.execution } : {}),
      state: record.phase,
      busy: this.jobs.has(record.agentId),
      updatedAt: record.updatedAt,
      ...(record.error ? { error: record.error } : {}),
      ...(record.previous ? { previousEnvironment: { profileId: record.previous.profileId, state: record.previous.phase } } : {}),
      ...(sharedBy.length ? { sharedBy } : {}),
    };
  }
  async begin(owner: string, agentId: string, profileId: string, duty?: string, permissionMode?: PermissionMode) {
    this.assertOpen();
    const agent = this.service.owned(agentId, owner);
    const profile = this.profiles(owner).find((p) => p.id === profileId);
    if (!profile) throw new WorkError("environment_profile_not_assigned", 403);
    if (this.sharedBinding(agentId)) throw new WorkError("environment_already_bound", 409);
    const existing = this.binding(agentId);
    if (existing) {
      if (existing.profileId !== profileId)
        throw new WorkError("environment_already_bound", 409);
      this.assertDuty(agentId, duty);
      return this.view(existing);
    }
    if (this.configuration.configuration(agent)?.host)
      throw new WorkError("host_already_bound", 409);
    // Validate private local inputs and the requested mode before making a billable request.
    this.bundle(profile);
    if (permissionMode && permissionMode !== "default" && !this.plannedModes(profile)[profile.kernel]?.includes(permissionMode))
      throw new WorkError("partner_permission_mode_unavailable", 409);
    for (const file of privateFiles(profile)) readFileSync(file.source);
    const record: Binding = {
      agentId,
      operationId: randomUUID(),
      profileId,
      profileHash: profileHash(profile),
      provider: profile.provider,
      phase: "creating",
      updatedAt: new Date().toISOString(),
    };
    const provider = await this.provider(record);
    this.assertOpen();
    const inserted = this.store.transaction(() => {
      if (this.binding(agentId) || this.sharedBinding(agentId)) return false;
      if (duty !== undefined) this.store.set(duties, agentId, duty);
      if (permissionMode && permissionMode !== "default") this.store.set(permissions, agentId, { mode: permissionMode });
      return this.store.insert(collection, agentId, record);
    });
    if (!inserted) {
      const winner = this.binding(agentId);
      if (winner?.profileId !== profileId)
        throw new WorkError("environment_already_bound", 409);
      this.assertDuty(agentId, duty);
      return this.view(winner);
    }
    this.launch(record, async () => {
      const managed = await syncGatewayCredentials(provider, profile);
      record.managedProfileKeys = Boolean(managed.github || managed.deepseek || managed.anthropic);
      record.ref = await provider.create(creation(profile, record.operationId, managed));
      this.save(record); // durable ID precedes bootstrap or further network work
      await this.bootstrap(owner, record, provider, profile, managed);
    });
    return this.view(record);
  }
  /**
   * Run a partner in another partner's environment: the same sandbox, Host and working directory, with no cloud
   * request. The partner keeps its own Router identity, conversations, memory and settings. It runs on the
   * environment's main kernel, or on `kernel`, one of those the profile offers: another runtime of the same Host. Repeating the request completes a binding that was recorded but not yet given to
   * Router.
   */
  async beginShared(owner: string, agentId: string, sharedFrom: string, duty?: string, kernel?: string, permissionMode?: PermissionMode) {
    this.assertOpen();
    await this.assertShareable(owner, sharedFrom, kernel, permissionMode);
    this.assertOpen();
    const agent = this.service.owned(agentId, owner), { record, profile, runtime } = this.shareable(owner, sharedFrom, kernel);
    let share = this.sharedBinding(agentId);
    if (share ? share.sharedFrom !== sharedFrom || share.operationId !== record.operationId
      || kernel !== undefined && (share.runtimeId ?? profile.runtimeId) !== runtime.runtimeId : this.binding(agentId))
      throw new WorkError("environment_already_bound", 409);
    if (share) this.assertDuty(agentId, duty);
    else {
      if (this.configuration.configuration(agent)?.host) throw new WorkError("host_already_bound", 409);
      share = { agentId, sharedFrom, operationId: record.operationId, createdAt: new Date().toISOString(),
        ...(runtime.runtimeId === profile.runtimeId ? {} : { runtimeId: runtime.runtimeId }) };
      this.assertLease();
      // No await since the checks above: the environment cannot be retired or the partner bound in between.
      this.store.transaction(() => {
        this.store.set(shared, agentId, share);
        if (duty !== undefined) this.store.set(duties, agentId, duty);
        if (permissionMode && permissionMode !== "default") this.store.set(permissions, agentId, { mode: permissionMode });
      });
    }
    const targetRuntimeId = share.runtimeId ?? profile.runtimeId;
    const host = { binding: share.operationId, runtimeId: targetRuntimeId, instanceName: "channel-host",
      instructions: sharedInstructions(profile.instructions ?? "", agent.name, this.duty(agentId)) };
    if (this.configuration.configuration(agent)?.host?.binding !== host.binding || this.configuration.configuration(agent)?.host?.runtimeId !== host.runtimeId)
      await this.configuration.edit(owner, agentId, (config) => { config.host = host; });
    return this.summary(owner, agentId);
  }
  async setPermissionMode(owner: string, agentId: string, mode: PermissionMode) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    const holder = this.sharedBinding(agentId)?.sharedFrom ?? agentId;
    if (this.permissionChanges.has(holder)) throw new WorkError("permission_change_in_progress", 409);
    const kernel = this.kernel(agentId);
    if (!kernel) throw new WorkError("environment_not_configured", 409);
    if (mode !== "default" && !(await this.liveModes(owner, agentId))[kernel]?.includes(mode))
      throw new WorkError("partner_permission_mode_unavailable", 409);
    this.assertLease();
    this.store.set(permissions, agentId, { mode, revision: randomUUID() });
  }
  private async withRuntimeLock<T>(owner: string, agentId: string, change: (record: Binding, share?: SharedBinding) => Promise<T>) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    const share = this.sharedBinding(agentId);
    const holder = share?.sharedFrom ?? agentId;
    if (this.permissionChanges.has(holder)) throw new WorkError("permission_change_in_progress", 409);
    const record = this.binding(holder);
    if (!record) throw new WorkError("environment_not_configured", 409);
    this.permissionChanges.set(holder, { agentId, previous: this.permissionMode(agentId) });
    try {
      return await change(await this.wakeForPermission(record), share);
    } finally {
      this.permissionChanges.delete(holder);
    }
  }
  async switchKernel(owner: string, agentId: string, kernel: string, checkIdle: () => void,
    authenticate: () => Promise<void>, beforeCommit: () => void, afterCommit: () => Promise<void>) {
    if (this.options.execution !== "native") throw new WorkError("kernel_switch_native_only", 409);
    return this.withRuntimeLock(owner, agentId, async (record, share) => {
      checkIdle();
      const agent = this.service.owned(agentId, owner);
      const current = this.configuration.configuration(agent)?.host;
      if (record.phase !== "ready" || !current || current.binding !== record.operationId ||
          (share && share.operationId !== current.binding)) throw new WorkError("environment_not_ready", 409);
      const previous = this.permissionMode(agentId);
      if (kernel === this.kernel(agentId)) return { kernel, permissionMode: previous, permissionReset: false };
      const target = runtimes(this.profile(record)).find(r => r.kernel === kernel);
      if (!target) throw new WorkError("environment_kernel_not_available", 409);
      await authenticate();
      await this.assertShareable(owner, record.agentId, kernel);
      const http = this.http(record.agentId, record.operationId);
      const base = await http.request("/v1/runtimes/inspect", {body:{runtimeId:target.runtimeId}});
      if (!base.available || base.id !== target.runtimeId || (base.kernel && base.kernel !== kernel))
        throw new WorkError("environment_kernel_not_ready", 409);
      const mode = previous !== "default" && base.permissionModes?.includes(previous) ? previous : "default";
      const runtimeId = target.runtimeId;
      await this.configuration.edit(owner, agentId, config => {
        this.assertLease();
        checkIdle();
        const host = config.host;
        if (!host || host.binding !== current.binding || host.instanceName !== current.instanceName || host.runtimeId !== current.runtimeId)
          throw new WorkError("permission_session_changed", 409);
        beforeCommit();
        host.runtimeId = runtimeId;
      }, undefined, true);
      this.runtime(agentId);
      this.store.set(permissions, agentId, { mode });
      await afterCommit();
      return { kernel, permissionMode: mode, permissionReset: mode !== previous };
    });
  }
  private async wakeForPermission(record: Binding): Promise<Binding> {
    if (record.phase !== "sleeping" && record.phase !== "resuming") return record;
    this.wake(record.agentId, record.operationId);
    await this.jobs.get(record.agentId)?.promise;
    const current = this.binding(record.agentId);
    if (!current || current.operationId !== record.operationId) throw new WorkError("environment_binding_changed", 409);
    return current;
  }
  private async resumeHost(record: Binding, profile: Profile, provider: EnvironmentProvider, managed: GatewayCredentials, id: string, explicit = false) {
    const selection = admitted(profile, managed);
    const options = record.managedProfileKeys && !selection.modelCredentials ? { ...selection, modelCredentials: {} } : selection;
    const info = await provider.resume(id, profile.lifetimeSeconds,
      this.options.execution === "native" ? { ...options, repairUnhealthyHost: explicit } : options);
    if (info.state !== "running") throw new WorkError("environment_resume_pending", 409);
    if (info.hostUpdatePending) this.registerNativeUpdate(record);
    else this.pendingHostUpgrades.delete(record.agentId);
  }
  private async ensureHostConfiguration(owner: string, record: Binding, profile: Profile, provider: EnvironmentProvider,
    managed: GatewayCredentials, id: string, stopWorkers: boolean) {
    const native = this.options.execution === "native", bundled = this.bundle(profile, managed);
    const desired = native ? this.nativeHostConfig(record, bundled) : bundled;
    const manifest = readyManifest(desired, readFileSync(this.token(record), "utf8"));
    const directory = native ? await this.environmentDirectory(provider, id) : profile.directory;
    const configPath = posix.join(directory, "host.json"), readyPath = posix.join(directory, "ready.json");
    const current = await Promise.all([provider.readFile(id, configPath), provider.readFile(id, readyPath)])
      .then(([installed, marker]) => Buffer.from(installed).equals(Buffer.from(desired)) && Buffer.from(marker).equals(Buffer.from(manifest)))
      .catch(() => false);
    if (record.hostRestartPending || !current) {
      const refresh = async () => {
        record.hostRestartPending = true;
        this.save(record);
        await provider.writeFile(id, configPath, desired);
        await provider.writeFile(id, readyPath, manifest);
        await provider.pause(id);
        await this.resumeHost(record, profile, provider, managed, id);
      };
      if (stopWorkers) await this.withStoppedRuntimes(owner, record.agentId, refresh, async () => {});
      else await refresh();
    }
    await this.ready(record, profile, provider);
    delete record.hostRestartPending;
    record.managedProfileKeys = Boolean(managed.github || managed.deepseek || managed.anthropic);
    this.save(record);
  }
  /** Replace a stopped execution environment, retaining the Agent's identity and channels. */
  async replace(owner: string, agentId: string, profileId: string, expectedOperationId: string) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    this.assertOwnEnvironment(agentId);
    this.assertUnshared(agentId);
    const old = this.binding(agentId);
    if (!old || old.operationId !== expectedOperationId) throw new WorkError("environment_binding_changed", 409);
    if (this.jobs.has(agentId) || this.sshActive.has(agentId)) throw new WorkError("environment_operation_running", 409);
    if (old.previous) throw new WorkError("environment_previous_replacement_retained", 409);
    if (old.phase !== "paused" && old.phase !== "deleted") throw new WorkError("environment_pause_before_replace", 409);
    const profile = this.profiles(owner).find(p => p.id === profileId);
    if (!profile) throw new WorkError("environment_profile_not_assigned", 403);
    this.bundle(profile);
    for (const file of privateFiles(profile)) readFileSync(file.source);
    if (old.ref && (await (await this.provider(old)).info(old.ref.id)).state !== (old.phase === "deleted" ? "missing" : "paused"))
      throw new WorkError("environment_stop_unconfirmed", 409);
    this.assertOpen();
    if (this.jobs.has(agentId) || this.sshActive.has(agentId) || this.binding(agentId)?.operationId !== expectedOperationId || this.binding(agentId)?.phase !== old.phase)
      throw new WorkError("environment_binding_changed", 409);
    // A partner may have started sharing the environment while the provider was asked.
    this.assertUnshared(agentId);
    const record: Binding = {
      agentId, operationId: randomUUID(), profileId, profileHash: profileHash(profile), provider: profile.provider,
      phase: "creating", updatedAt: new Date().toISOString(), previous: old,
    };
    this.save(record);
    this.launch(record, async () => {
      const provider = await this.provider(record);
      const managed = await syncGatewayCredentials(provider, profile);
      record.managedProfileKeys = Boolean(managed.github || managed.deepseek || managed.anthropic);
      record.ref = await provider.create(creation(profile, record.operationId, managed));
      this.save(record);
      await this.bootstrap(owner, record, provider, profile, managed);
    });
    return this.view(record);
  }
  /** Return to the retained, stopped environment. Both sets of files remain intact. */
  async rollbackReplacement(owner: string, agentId: string, expectedOperationId: string) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    this.assertOwnEnvironment(agentId);
    this.assertUnshared(agentId);
    const current = this.binding(agentId);
    if (!current?.previous || current.operationId !== expectedOperationId) throw new WorkError("environment_binding_changed", 409);
    if (this.jobs.has(agentId) || this.sshActive.has(agentId)) throw new WorkError("environment_operation_running", 409);
    if (!["paused", "deleted", "needs_action"].includes(current.phase)) throw new WorkError("environment_pause_before_replace", 409);
    if (!current.ref) throw new WorkError("environment_creation_requires_operator_reconciliation", 409);
    this.launch(current, async () => {
      const state = (await (await this.provider(current)).info(current.ref!.id)).state;
      if (state !== "paused" && state !== "missing") throw new WorkError("environment_stop_unconfirmed", 409);
      const old = structuredClone(current.previous!);
      const profile = this.profile(old);
      const previousState = old.ref ? (await (await this.provider(old)).info(old.ref.id)).state : "missing";
      if (previousState === "missing") throw new WorkError("previous_environment_missing", 409);
      if (previousState !== "paused") throw new WorkError("previous_environment_stop_unconfirmed", 409);
      this.save(old);
      try {
        await this.configuration.replaceHost(owner, agentId, {
          binding: old.operationId, runtimeId: old.runtimeId ?? profile.runtimeId, instanceName: "channel-host",
          instructions: profile.instructions ?? "",
        });
        this.store.set("retired_environments", current.operationId, { ...current, previous: undefined });
      } catch (error) {
        this.save(current);
        throw error;
      }
    }, "retirement");
    return this.view(current);
  }
  private bundle(profile: Profile, managed?: GatewayCredentials) {
    const content = readFileSync(profile.hostConfigFile, "utf8");
    const config = JSON.parse(content) as {
      interactionTimeoutMs?: number;
      runtimes?: HostRuntimeEntry[];
      stateDirectory?: string;
    };
    // Every kernel the profile offers is a runtime of this Host, and all of them work in the main one's directory.
    const [main, ...others] = runtimes(profile).map((offered) => config.runtimes?.find((r) => r.id === offered.runtimeId && r.kernel === offered.kernel));
    if (!main || others.some((runtime) => !runtime || runtime.cwd !== main.cwd))
      throw new WorkError("environment_runtime_profile_mismatch", 409);
    if (this.options.execution === "native") config.runtimes = [main, ...others.filter(runtime => runtime !== undefined)];
    for (const runtime of config.runtimes ?? []) {
      if (this.options.execution === "native" && this.options.standby?.some(id => id === runtime.id) &&
          isLocalKernel(runtime.kernel) && runtime.kernel !== "pi") {
        const command = runtime.kernel === "codex" ? findCodex()?.command : findTool(runtime.kernel);
        if (command) runtime.command = command;
      }
      if (runtime.kernel === "claude" && (managed?.anthropic || runtime.env?.ANTHROPIC_API_KEY === "gateway-managed")) {
        const env = runtime.env ??= {};
        delete env.ANTHROPIC_BASE_URL;
        if (managed?.anthropic) {
          env.ANTHROPIC_API_KEY = "gateway-managed";
          if (profile.anthropicBaseUrl) env.ANTHROPIC_BASE_URL = profile.anthropicBaseUrl;
        } else delete env.ANTHROPIC_API_KEY;
      }
      if (runtime.kernel === "dsh") {
        if (managed?.deepseek) (runtime.env ??= {}).DEEPSEEK_API_KEY = "gateway-managed";
        else if (runtime.env?.DEEPSEEK_API_KEY === "gateway-managed") delete runtime.env.DEEPSEEK_API_KEY;
      }
    }
    const list = config.runtimes ?? [];
    const offeredIds = new Set(runtimes(profile).map(runtime => runtime.runtimeId));
    for (const runtime of list) {
      if (!offeredIds.has(runtime.id)) continue;
      // The Host intersects these native choices with each model's menu. An explicit owner policy always wins.
      const speeds = kernelProfile(runtime.kernel).speedSettings;
      if (!runtime.allowedSettings && speeds) runtime.allowedSettings = speeds;
      configurePermissionModes(runtime);
    }
    delete config.interactionTimeoutMs;
    return JSON.stringify(config);
  }
  private launch(
    record: Binding,
    operation: () => Promise<void>,
    kind: "operation" | "upkeep" | "retirement" = "operation",
  ) {
    if (this.jobs.has(record.agentId))
      throw new WorkError("environment_operation_running", 409);
    if (kind !== "upkeep") this.renewalFailures.delete(record.agentId);
    const job = Promise.resolve()
      .then(() => {
        this.assertOpen();
        return operation();
      })
      .catch((error) => {
        const code =
          error instanceof WorkError
            ? error.message
            : "environment_operation_unconfirmed";
        const unchanged =
          record.phase === "ready" &&
          code === "agent_has_active_or_unknown_run";
        this.save({
          ...record,
          phase: unchanged ? "ready" : "needs_action",
          error: code,
        });
      })
      .finally(() => {
        this.jobs.delete(record.agentId);
      });
    this.jobs.set(record.agentId, { kind, promise: job });
    // A journal failure must stop new work, without an unhandled rejection.
    void job.catch(() => this.abortCoordinator());
  }
  private async exec(
    provider: EnvironmentProvider,
    id: string,
    argv: string[],
  ) {
    this.assertOpen();
    let exit: number | null = null;
    for await (const _ of provider.exec(id, argv, {
      timeoutSeconds: 60,
      onExit: (e) => {
        exit = e.exitCode;
      },
    })) {
      /* Never log private command output. */
    }
    if (exit !== 0)
      throw new WorkError("environment_bootstrap_command_failed", 502);
  }
  /** Writes one private file for the environment's user alone, in a directory nobody else can enter. */
  private async privateUpload(provider: EnvironmentProvider, id: string, destination: string, content: string | Uint8Array) {
    await this.exec(provider, id, ["mkdir", "-p", "--", posix.dirname(destination)]);
    await this.exec(provider, id, ["chmod", "--", "700", posix.dirname(destination)]);
    await provider.writeFile(id, destination, content);
    await this.exec(provider, id, ["chmod", "--", "600", destination]);
  }
  private token(record: Binding) {
    return join(this.directory, "agents", record.agentId, "environments", record.operationId, "environment-token");
  }
  private async bootstrap(
    owner: string,
    record: Binding,
    provider: EnvironmentProvider,
    profile: Profile,
    managed?: GatewayCredentials,
  ) {
    const id = record.ref!.id;
    record.phase = "starting";
    delete record.error;
    this.save(record);
    const runtimeId = record.runtimeId ?? profile.runtimeId;
    const config = this.bundle(profile, managed),
      tokenFile = this.token(record);
    let token: string;
    try {
      token = readFileSync(tokenFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      token = randomBytes(32).toString("base64url");
      privateFile(tokenFile, token);
    }
    // A native Host is already waiting for these files; a sandbox image's entrypoint waits for them too.
    if (this.options.execution === "native") await this.installNativeHost(provider, id, record, config, token);
    else await this.installSandboxHost(provider, id, profile, config, token, managed);
    await this.ready(record, profile, provider);
    const host = { runtimeId, instanceName: "channel-host",
      instructions: profile.instructions ?? "", binding: record.operationId };
    const configured = this.configuration.configuration(this.service.owned(record.agentId, owner));
    if (record.previous && configured?.host?.binding !== record.operationId)
      await this.configuration.replaceHost(owner, record.agentId, host);
    else await this.configuration.edit(owner, record.agentId, config => { config.host = host; });
    record.phase = "ready";
    delete record.error;
    this.save(record);
    this.activity.set(record.agentId, Date.now());
  }
  private async installSandboxHost(provider: EnvironmentProvider, id: string, profile: Profile, config: string, token: string, managed?: GatewayCredentials) {
    const gatewayCodex = managed?.codex;
    await this.exec(provider, id, ["mkdir", "-p", "--", profile.directory]);
    await this.exec(provider, id, ["chmod", "--", "700", profile.directory]);
    // The image's entrypoint is already waiting. Publish readiness only after all private files.
    for (const file of privateFiles(profile)) {
      if (gatewayCodex?.destinations.has(file.destination)) continue;
      // A key the gateway holds stays out of the sandbox: the file the kernel reads gets a placeholder.
      await this.privateUpload(provider, id, file.destination,
        managed?.gemini?.destinations.has(file.destination) ? GEMINI_KEY_PLACEHOLDER : readFileSync(file.source));
    }
    const dir = profile.directory;
    await provider.writeFile(id, posix.join(dir, "host.json.upload"), config);
    await provider.writeFile(id, posix.join(dir, "token.upload"), token);
    await this.exec(provider, id, [
      "chmod",
      "--",
      "600",
      posix.join(dir, "host.json.upload"),
      posix.join(dir, "token.upload"),
    ]);
    await this.exec(provider, id, [
      "mv",
      "--",
      posix.join(dir, "host.json.upload"),
      posix.join(dir, "host.json"),
    ]);
    await this.exec(provider, id, [
      "mv",
      "--",
      posix.join(dir, "token.upload"),
      posix.join(dir, "token"),
    ]);
    await provider.writeFile(
      id,
      posix.join(dir, "ready.json.upload"),
      readyManifest(config, token),
    );
    await this.exec(provider, id, [
      "mv",
      "--",
      posix.join(dir, "ready.json.upload"),
      posix.join(dir, "ready.json"),
    ]);
    // A fresh image provisions its Unix account in the startup script. No real login file
    // has been uploaded. Wait for that account before publishing the ready binding to Router.
    if (gatewayCodex) {
      const deadline = Date.now() + 180_000;
      for (;;) {
        this.assertOpen();
        try { await provider.prepareCodexAuth!(id); break; }
        catch (error) {
          if ((error as { code?: string }).code !== "codex_user_not_ready" || Date.now() >= deadline) throw error;
          await delay(1000, undefined, { signal: this.controller.signal });
        }
      }
    }
  }
  // Native resume starts a Host. Update the files under
  // the coordinator lease first, including paused environments without waking them.
  private normalizeRuntimeIds() {
    for (const { id, value: record } of [...this.store.entries<Binding>(collection), ...this.store.entries<SharedBinding>(shared)]) {
      if (!record.operationId) continue;
      const agent = this.service.agent(id);
      const config = this.configuration.configuration(agent), host = config?.host;
      if (!host || host.binding !== record.operationId) continue;
      const match = /^(.+)--(ask|auto|bypass)$/.exec(host.runtimeId);
      if (!match) continue;
      const owner = this.binding(this.sharedFrom(agent.id) ?? agent.id);
      const profile = this.options.profiles.find(item => item.id === owner?.profileId);
      if (!profile || !runtimes(profile).some(item => item.runtimeId === match[1])) continue;
      // Commit the preference first. A restart before the atomic rename repeats the same assignments.
      this.store.set(permissions, agent.id, { mode: match[2] });
      host.runtimeId = match[1]!;
      privateFile(join(this.configuration.agentDirectory(agent.id), "channels.json"), { agents: [config] });
    }
  }
  private syncNativeHosts() {
    const base = dirname(this.options.configFile), root = join(base, "native-environments");
    const source = join(base, "native-host.json");
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
        !this.options.profiles.some(p => p.hostConfigFile === source)) return;
    const master = JSON.parse(readFileSync(source, "utf8")) as NativeHost;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name, "files"), file = join(dir, "host.json"), marker = join(dir, "ready.json");
      try {
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
            !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
            !lstatSync(join(dir, "token"), { throwIfNoEntry: false })?.isFile()) continue;
        const installed = readFileSync(file, "utf8"), current = JSON.parse(installed) as NativeHost;
        // The first runtime is the profile's main one. Only add runtimes from its own workspace.
        const main = current.runtimes[0];
        const profile = this.options.profiles.find(p => p.hostConfigFile === source &&
          p.runtimeId === main?.id && p.kernel === main.kernel);
        const desired = mergeNativeHost(current, master);
        if (profile && main?.cwd) {
          const offered = JSON.parse(this.bundle(profile)) as NativeHost;
          for (const runtime of offered.runtimes)
            if (!desired.runtimes.some(r => r.id === runtime.id)) desired.runtimes.push({ ...runtime, cwd: main.cwd });
        }
        const content = JSON.stringify(desired) === JSON.stringify(current) ? installed : JSON.stringify(desired);
        const ready = readyManifest(content, readFileSync(join(dir, "token"), "utf8"));
        if (content !== installed) privateFile(file, content);
        if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile() || readFileSync(marker, "utf8") !== ready)
          privateFile(marker, ready);
      } catch (error) {
        // An incomplete or corrupt directory must not prevent unrelated Hosts from starting.
        process.stderr.write(JSON.stringify({ event: "mau.native_host_sync_failed", id: entry.name,
          error: error instanceof Error ? error.name : "unknown" }) + "\n");
      }
    }
  }
  /** The directory of a native environment, where its Host configuration and state live. */
  private async environmentDirectory(provider: EnvironmentProvider, id: string) {
    const { directory } = await provider.info(id);
    if (!directory) throw new WorkError("environment_working_directory_unknown", 409);
    return directory;
  }
  /** A native environment's default workspace, next to the local configuration so deleting the environment keeps it. */
  private nativeWorkspace(operationId: string) {
    const workspace = join(dirname(this.options.configFile), "workspaces", operationId);
    // A migrated workspace can link to its original directory. Host binds sessions to the cwd string.
    return lstatSync(workspace, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(workspace) : workspace;
  }
  /**
   * A native environment's Host configuration: state stays inside the environment, and a runtime that names no
   * directory works in a workspace of the owner's. Written before the ready file the Host waits for.
   */
  private nativeHostConfig(record: Binding, config: string) {
    const parsed = JSON.parse(config) as NativeHost;
    nativeRelays(parsed);
    parsed.stateDirectory = "host-state";
    for (const runtime of parsed.runtimes ?? []) {
      if (runtime.cwd === undefined || runtime.cwd === ".") runtime.cwd = this.nativeWorkspace(record.operationId);
      if (!posix.isAbsolute(runtime.cwd)) runtime.cwd = resolve(dirname(this.options.configFile), runtime.cwd);
      mkdirSync(runtime.cwd, { recursive: true, mode: 0o700 });
    }
    return JSON.stringify(parsed);
  }
  private async installNativeHost(provider: EnvironmentProvider, id: string, record: Binding, config: string, token: string) {
    const desired = this.nativeHostConfig(record, config), directory = await this.environmentDirectory(provider, id);
    await provider.writeFile(id, posix.join(directory, "host.json"), desired);
    await provider.writeFile(id, posix.join(directory, "token"), token);
    // The Host starts when this marker names what it read: the configuration is in place first.
    await provider.writeFile(id, posix.join(directory, "ready.json"), readyManifest(desired, token));
  }
  /** Where a native environment's files belong: its runtime's directory, or the workspace kept for it. */
  private nativeFiles(record: Binding, cwd: unknown) {
    if (typeof cwd !== "string" || !cwd) throw new WorkError("environment_working_directory_unknown", 409);
    const environmentRoot = realpathSync(join(dirname(this.options.configFile), "native-environments"));
    const path = realpathSync(cwd === "." ? this.nativeWorkspace(record.operationId) : resolve(dirname(this.options.configFile), cwd));
    if (path === environmentRoot || path.startsWith(environmentRoot + sep)) throw new WorkError("environment_working_directory_unknown", 409);
    return path;
  }
  /** Private staging on the way from a browser download into the owner's workspace. */
  private async nativeStage(provider: EnvironmentProvider, id: string) {
    const stage = join(await this.environmentDirectory(provider, id), "staging");
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    return stage;
  }
  http(
    agentId: string,
    operationId: string,
    allowStarting = false,
    options: { activity?: boolean } = {},
  ): ServiceHttp {
    const coordinator = this, marksActivity = options.activity !== false;
    return new (class extends ServiceHttp {
      override async request(
        path: string,
        request: Parameters<ServiceHttp["request"]>[1] = {},
      ) {
        const record = coordinator.bound(agentId, operationId);
        if (!record?.ref || (!allowStarting && record.phase !== "ready"))
          throw new WorkError("environment_not_ready", 409);
        const profile = coordinator.profile(record),
          provider = await coordinator.provider(record);
        const endpoint = await coordinator.endpoint(record, provider, profile.port);
        const file = await open(coordinator.token(record), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let token: string;
        try {
          if (!(await file.stat()).isFile()) throw new WorkError("environment_not_ready", 409);
          token = (await file.readFile("utf8")).trim();
        } finally { await file.close(); }
        // Both awaits can cross a pause, rotation, or reassignment to a shared environment.
        const current = coordinator.bound(agentId, operationId);
        if (!current?.ref || current.ref.id !== record.ref.id || current.agentId !== record.agentId ||
            (!allowStarting && current.phase !== "ready"))
          throw new WorkError("environment_not_ready", 409);
        // Reconnecting Router workers probe the Host after a refused pause. Only real work extends the idle window.
        if (marksActivity && !path.startsWith("/v1/changes?") && path !== "/v1/health" && path !== "/v1/runtimes/inspect") coordinator.activity.set(record.agentId, Date.now());
        const headers = new Headers(endpoint.headers);
        new Headers(request.headers).forEach((v, k) => headers.set(k, v));
        const host = new ServiceHttp(endpoint.url, token);
        return host.request(path, { ...request, headers });
      }
    })(`https://${agentId}.mau.invalid`, "");
  }
  host(agentId: string, operationId: string) {
    return new HttpAgentHost(this.http(agentId, operationId));
  }
  /** Trusted file relay into a ready sandbox, rooted at the runtime's working directory. Never exposed to the model. */
  async files(agentId: string, operationId: string): Promise<SandboxFiles> {
    const record = this.bound(agentId, operationId);
    if (!record?.ref || record.phase !== "ready")
      throw new WorkError("environment_not_ready", 409);
    const profile = this.profile(record), provider = await this.provider(record), id = record.ref.id;
    const config = JSON.parse(readFileSync(profile.hostConfigFile, "utf8")) as { runtimes?: Array<{ id: string; cwd?: unknown }> };
    const cwd = config.runtimes?.find(r => r.id === profile.runtimeId)?.cwd;
    const native = this.options.execution === "native";
    const directory = remotePath.safeParse(native ? this.nativeFiles(record, cwd) : cwd);
    if (!directory.success) throw new WorkError("environment_working_directory_unknown", 409);
    const stageDirectory = native ? await this.nativeStage(provider, id) : undefined;
    this.activity.set(record.agentId, Date.now());
    return {
      ...(stageDirectory ? { stageDirectory } : {}), directory: directory.data,
      exec: async (argv, options) => {
        const limit = options?.maxStdoutBytes ?? 64_000;
        let exitCode: number | null = null, size = 0;
        let stdout = "";
        for await (const chunk of provider.exec(id, argv, { timeoutSeconds: 30, onExit: (e) => { exitCode = e.exitCode; } })) {
          if (chunk.stream !== "stdout") continue;
          size += Buffer.byteLength(chunk.text);
          if (size > limit) throw new WorkError("environment_command_output_too_large", 502);
          stdout += chunk.text;
        }
        return { exitCode, stdout };
      },
      readFile: (path) => provider.readFile(id, path),
      writeFile: (path, data) => provider.writeFile(id, path, data),
    };
  }
  /**
   * Every Agent whose environment is ready, with its Host binding, runtime and kernel, for background observers that
   * must not wake it. Partners in one environment are listed separately and name the same operation; each names the
   * runtime it runs on.
   */
  readyBindings(only?: string) {
    const records = only ? [this.binding(this.sharedFrom(only) ?? only)] : this.store.entries<Binding>(collection).map(({ value }) => value);
    return records.filter((record): record is Binding => record?.phase === "ready" && !!record.ref)
      .flatMap((record) => (only ? [only] : [record.agentId, ...this.sharedBy(record.agentId)]).flatMap((agentId) => {
        const runtime = this.runtime(agentId);
        return runtime ? [{ agentId, operationId: record.operationId, kernel: runtime.kernel, runtimeId: runtime.runtimeId }] : [];
      }));
  }
  /** The runtime an Agent runs on and its kernel: the main one of its environment, or the one it was bound to in a shared one. */
  private runtime(agentId: string) {
    const share = this.sharedBinding(agentId), record = this.binding(share?.sharedFrom ?? agentId);
    const profile = record && this.options.profiles.find((p) => p.id === record.profileId);
    if (!record || !profile) return;
    const binding = share ?? record, base = binding.runtimeId ?? profile.runtimeId;
    const offered = runtimes(profile);
    // Router commits a change once. These local projections can be repaired after a crash
    // without replacing a holder's profile or changing any other partner on its Host.
    if (this.options.execution === "native" && profileHash(profile) === record.profileHash) {
      const host = this.configuration.configuration(this.service.agent(agentId))?.host;
      if (host && host.binding === binding.operationId) {
        const id = host.runtimeId;
        const committed = offered.find(r => r.runtimeId === id);
        if (committed && committed.runtimeId !== base) {
          this.store.transaction(() => {
            this.assertLease();
            this.store.set(share ? shared : collection, agentId, { ...binding, runtimeId:committed.runtimeId });
          });
        }
        if (committed) return committed;
      }
    }
    return offered.find(item => item.runtimeId === base);
  }
  /** The kernel an Agent runs on. */
  kernel(agentId: string) {
    return this.runtime(agentId)?.kernel;
  }
  /** The kernels a partner in the Agent's environment can run on, the main one first. */
  kernels(agentId: string) {
    const record = this.binding(this.sharedFrom(agentId) ?? agentId);
    const profile = record && this.options.profiles.find((p) => p.id === record.profileId);
    return profile ? runtimes(profile).map((item) => item.kernel) : [];
  }
  /** The runtimes of the Agent's environment, whichever of them it ran on. */
  runtimeIds(agentId: string) {
    const record = this.binding(this.sharedFrom(agentId) ?? agentId);
    const profile = record && this.options.profiles.find((p) => p.id === record.profileId);
    return profile ? runtimes(profile).map((item) => item.runtimeId) : [];
  }
  /** Identify the environment-specific model menu shared by partners on the same runtime. */
  modelMenu(agentId: string, requestedKernel?: string) {
    const holder = this.sharedFrom(agentId) ?? agentId, record = this.binding(holder);
    const kernel = requestedKernel ?? this.kernel(agentId);
    if (!record || !kernel) return undefined;
    return { key: `${holder}:${kernel}`, binding: record.operationId, ready: record.phase === "ready" };
  }
  /** What a kernel of the Agent's environment reports about itself now (Host discovery of its runtime). */
  async discover(agentId: string, kernel: string) {
    const holder = this.sharedFrom(agentId) ?? agentId, record = this.binding(holder);
    const profile = record && this.options.profiles.find((p) => p.id === record.profileId);
    const runtime = profile && runtimes(profile).find((item) => item.kernel === kernel);
    if (!record || !runtime) throw new WorkError("environment_kernel_not_available", 409);
    return this.http(holder, record.operationId).request("/v1/runtimes/discover", { body: { runtimeId: runtime.runtimeId } });
  }
  /** Native work outside Router runs (background subagents) keeps a ready environment awake, whichever partner's it is. */
  touch(agentId: string) {
    const holder = this.sharedFrom(agentId) ?? agentId;
    if (this.binding(holder)?.phase === "ready") this.activity.set(holder, Date.now());
  }
  private async ready(record: Binding, profile: Profile, provider?: EnvironmentProvider) {
    const deadline = Date.now() + 180_000,
      http = this.http(record.agentId, record.operationId, true);
    for (;;) {
      this.assertOpen();
      // A native Host whose workload ended will not listen: say so at once instead of waiting out the deadline.
      if (provider && this.options.execution === "native" && (await provider.info(record.ref!.id)).state !== "running")
        throw new WorkError("native_host_start_failed", 409);
      try {
        const health = await http.request("/v1/health");
        const ready = await http.request("/v1/runtimes/inspect", {
          body: { runtimeId: profile.runtimeId },
        });
        if (health.protocolVersion === 1 && ready.available) break;
      } catch {
        /* Keep the same environment while the image starts. */
      }
      if (Date.now() > deadline)
        throw new WorkError("environment_host_not_ready", 409);
      await delay(1000, undefined, { signal: this.controller.signal });
    }
  }
  private async acquireSsh(owner: string, agentId: string) {
    this.assertOpen(); this.service.owned(agentId, owner);
    this.assertOwnEnvironment(agentId);
    const running = this.jobs.get(agentId);
    if (running?.kind === "upkeep") await running.promise.catch(() => {});
    this.assertOpen();
    const record = this.binding(agentId);
    if (!record?.ref || record.phase !== "ready" || this.jobs.has(agentId))
      throw new WorkError("environment_not_ready", 409);
    const profile = this.profile(record);
    if (!profile.ssh) throw new WorkError("ssh_not_enabled", 409);
    const count = this.sshActive.get(agentId) ?? 0;
    if (count >= 8) throw new WorkError("ssh_connection_limit", 429);
    this.sshActive.set(agentId, count + 1); this.activity.set(agentId, Date.now());
    let released = false;
    return { record, profile, port: profile.ssh.port, release: () => {
      if (released) return; released = true;
      const remaining = (this.sshActive.get(agentId) ?? 1) - 1;
      if (remaining) this.sshActive.set(agentId, remaining); else this.sshActive.delete(agentId);
      this.activity.set(agentId, Date.now());
    } };
  }
  async prepareSsh(owner: string, agentId: string, publicKey: string) {
    const lease = await this.acquireSsh(owner, agentId);
    const previous = this.sshPreparing.get(agentId);
    const pending = (async () => {
      await previous?.catch(() => {});
      this.assertOpen();
      return prepareSsh(await this.provider(lease.record), lease.record.ref!.id,
        lease.profile.directory, join(this.directory, "agents", agentId), lease.port, publicKey);
    })();
    this.sshPreparing.set(agentId, pending);
    try { return await pending; }
    finally { lease.release(); if (this.sshPreparing.get(agentId) === pending) this.sshPreparing.delete(agentId); }
  }
  async connectSsh(owner: string, agentId: string, keyId: string): Promise<SshConnection> {
    const lease = await this.acquireSsh(owner, agentId);
    try {
      const provider = await this.provider(lease.record);
      const endpoint = await this.endpoint(lease.record, provider, lease.port);
      const token = readFileSync(join(this.directory, "agents", agentId, "ssh-token"), "utf8");
      return { url: new URL("/ssh", endpoint.url), headers: { ...endpoint.headers,
        Authorization: "Bearer " + token, "X-Mau-Ssh-Key": keyId }, release: lease.release };
    } catch (error) { lease.release(); throw error; }
  }
  async action(
    owner: string,
    agentId: string,
    action: "resume" | "pause" | "destroy" | "reconcile",
  ) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    this.assertOwnEnvironment(agentId);
    if (action === "destroy") this.assertUnshared(agentId);
    // Renewal is background upkeep; a lifecycle request waits for it instead of failing.
    const running = this.jobs.get(agentId);
    if (running?.kind === "upkeep") await running.promise.catch(() => {});
    this.assertOpen();
    const record = this.binding(agentId);
    if (!record) throw new WorkError("environment_not_configured", 404);
    if (this.jobs.has(agentId))
      throw new WorkError("environment_operation_running", 409);
    if (this.sshActive.has(agentId)) throw new WorkError("environment_has_active_ssh", 409);
    if (record.phase === "deleted")
      throw new WorkError("environment_deleted_create_new_agent", 409);
    if (action === "destroy") this.assertUnshared(agentId);
    this.launch(record, () => this.lifecycle(owner, record, action, action === "resume"), action === "destroy" ? "retirement" : "operation");
    return this.view(record);
  }
  /**
   * Router calls this while deliverable work waits; only an idle-paused environment wakes. Work waiting for any
   * partner in the environment wakes it.
   */
  wake(agentId: string, binding: string) {
    try {
      const record = this.bound(agentId, binding);
      if (record?.phase !== "sleeping" || this.jobs.has(record.agentId)) return;
      this.assertOpen();
      this.launch(record, () => this.lifecycle(this.service.agent(record.agentId).owner, record, "resume"));
    } catch {
      /* Router asks again on its next tick. */
    }
  }
  private async lifecycle(
    owner: string,
    record: Binding,
    action: "resume" | "pause" | "destroy" | "reconcile" | "sleep",
    explicitResume = false,
  ) {
    const agentId = record.agentId;
    if (action === "pause" && record.phase === "sleeping") {
      // Already paused in the cloud; only stop waking it for new messages.
      record.phase = "paused";
      this.save(record);
      return;
    }
    const provider = await this.provider(record);
    if (!record.ref) {
      const found = await provider.list({
        "mau-operation": record.operationId,
      });
      if (found.length !== 1)
        throw new WorkError(
          "environment_creation_requires_operator_reconciliation",
          409,
        );
      record.ref = { provider: record.provider, id: found[0]!.id };
      this.save(record);
    }
    const id = record.ref.id;
    if (action === "destroy" || action === "pause" || action === "sleep") {
      // Stop workers and reject active/uncertain native work before cloud lifecycle changes.
      await this.withStoppedRuntimes(
        owner, agentId,
        async () => {
          record.phase = action === "destroy" ? "deleting" : "pausing";
          delete record.error;
          this.save(record);
          if (action === "destroy") {
            await provider.destroy(id);
            record.phase = "deleted";
          } else {
            for (let attempt = 0; ; attempt++) {
              try { await provider.pause(id); break; }
              catch (error) {
                if (action !== "sleep" || (error as { code?: string } | null)?.code !== "environment_busy") throw error;
                const state = (await provider.info(id)).state;
                if (state === "paused") break;
                if (state !== "running") throw error;
                if (attempt === 0) {
                  await provider.setTimeout(id, this.profile(record).lifetimeSeconds);
                  // Keep workers and polling stopped while an overlapping guest response drains.
                  await delay(1_000, undefined, { signal: this.controller.signal });
                  continue;
                }
                // A longer request keeps working. Maintenance retries at its next idle check.
                record.phase = "ready";
                this.save(record);
                return;
              }
            }
            const deadline = Date.now() + 180_000;
            while ((await provider.info(id)).state !== "paused") {
              this.assertOpen();
              if (Date.now() > deadline)
                throw new WorkError("environment_pause_unconfirmed", 409);
              await delay(1000, undefined, {
                signal: this.controller.signal,
              });
            }
            record.phase = action === "sleep" ? "sleeping" : "paused";
          }
          this.save(record);
        },
        async () => {
          record.phase = "needs_action";
          record.error = "environment_lifecycle_unconfirmed";
          this.save(record);
        },
      );
      return;
    }
    const state = (await provider.info(id)).state;
    if (state === "missing")
      throw new WorkError(
        "environment_missing_explicit_replacement_required",
        409,
      );
    if (action === "reconcile" && state === "paused") {
      record.phase = "paused";
      delete record.error;
      this.save(record);
      return;
    }
    const profile = this.profile(record);
    record.phase = "resuming";
    delete record.error;
    this.save(record);
    const managed = await syncGatewayCredentials(provider, profile);
    await this.resumeHost(record, profile, provider, managed, id, explicitResume);
    const config = this.configuration.configuration(
      this.service.agent(agentId),
    );
    if (config?.host?.binding !== record.operationId)
      await this.bootstrap(owner, record, provider, profile, managed);
    else {
      // The provider has installed the placeholder before starting the restored workload.
      // An environment made before the gateway held its Gemini key still has the key in its files: replace it.
      for (const destination of managed.gemini?.destinations ?? [])
        await this.privateUpload(provider, id, destination, GEMINI_KEY_PLACEHOLDER);
      await this.ensureHostConfiguration(owner, record, profile, provider, managed, id, state === "running");
      record.phase = "ready";
      delete record.error;
      this.save(record);
    }
    this.activity.set(agentId, Date.now());
  }
  /**
   * Quiesce every partner running in the environment: the sharing partners first, then the Agent that has it, so
   * that a busy partner refuses the operation before anything is stopped for the others.
   */
  private withStoppedRuntimes(owner: string, agentId: string, operation: () => Promise<void>, rollback: () => Promise<void>) {
    // A partner being deleted has passed its own active-run check and no longer has a runtime to stop.
    const partners = this.sharers(agentId).filter((agent) => agent.status !== "deleting").map((agent) => agent.id);
    const stopped = (index: number): Promise<void> => index < partners.length
      ? this.configuration.withStoppedRuntime(owner, partners[index]!, () => stopped(index + 1), async () => {})
      : this.configuration.withStoppedRuntime(owner, agentId, operation, rollback);
    return stopped(0);
  }
  assertReady(agentId: string, operationId: string) {
    const b = this.bound(agentId, operationId);
    this.assertOpen();
    if (b?.phase !== "ready")
      throw new WorkError("environment_not_ready", 409);
  }
  // Provider adoption rediscovers these on every boot. They never block a resume.
  private readonly pendingHostUpgrades = new Set<string>();
  nativeThreadsIdle: (agentId: string) => boolean = () => true;
  private registerNativeUpdate(record: Binding) {
    if (this.options.execution !== "native" || this.closed || this.pendingHostUpgrades.has(record.agentId)) return;
    const current = this.binding(record.agentId);
    if (!current?.ref || current.operationId !== record.operationId || current.ref.id !== record.ref?.id) return;
    this.pendingHostUpgrades.add(record.agentId);
  }
  /** A worker or an observer may be the first successful adopter after startup failed. */
  private async endpoint(record: Binding, provider: EnvironmentProvider, port: number) {
    const id = record.ref!.id;
    const endpoint = await provider.httpEndpoint(id, port);
    if (this.options.execution === "native" && !this.pendingHostUpgrades.has(record.agentId)) {
      // New native providers include the flag on the endpoint, avoiding another info read on the hot path.
      const pending = "hostUpdatePending" in endpoint ? endpoint.hostUpdatePending : (await provider.info(id)).hostUpdatePending;
      if (pending) this.registerNativeUpdate(record);
    }
    return endpoint;
  }
  /** Recover each ready physical Host once, before Router takes its first snapshot. */
  async adoptNative() {
    if (this.options.execution !== "native") return;
    await Promise.all(this.store.entries<Binding>(collection).map(async ({ value: record }) => {
      if (!record.ref || record.phase !== "ready") return;
      try {
        const provider = await this.provider(record);
        await this.endpoint(record, provider, this.profile(record).port);
      } catch {
        // An unavailable Host must not take down unrelated partners. Normal worker retries remain enabled.
        process.stderr.write(JSON.stringify({ event: "mau.native_host_unavailable", agentId: record.agentId }) + "\n");
      }
    }));
  }
  checkNativeUpdate(agentId?: string) {
    if (this.closed || !this.pendingHostUpgrades.size) return;
    const holder = agentId && (this.sharedBinding(agentId)?.sharedFrom ?? agentId);
    for (const id of this.pendingHostUpgrades) {
      if ((holder && holder !== id) || this.jobs.has(id)) continue;
      const record = this.binding(id);
      if (record?.phase !== "ready" || !record.ref) continue;
      const ref = record.ref;
      this.launch(record, async () => {
        const provider = await this.provider(record);
        if (!(await provider.info(ref.id)).hostUpdatePending) { this.pendingHostUpgrades.delete(id); return; }
        const agents = [id, ...this.sharedBy(id)];
        const runtimes = await Promise.all(agents.map(agent => this.service.runtime(agent)));
        const busy = () => agents.some(agent => !this.nativeThreadsIdle(agent)) || runtimes.some(runtime => runtime.work.list().length || runtime.store.runs.active() ||
          runtime.extension?.communication?.ledger.dueInputs(1).length);
        const idle = async () => (await this.http(id, record.operationId, false, { activity: false })
          .request("/v1/health").catch(() => null))?.activeRuns === 0;
        if (busy() || !await idle()) return;
        // Freeze every sharer and recheck both sides. A claim can arrive during the health probe.
        await this.withStoppedRuntimes(this.service.agent(id).owner, id, async () => {
          if (!await idle() || busy()) return;
          const profile = this.profile(record);
          await provider.pause(ref.id);
          await provider.resume(ref.id, profile.lifetimeSeconds, { repairUnhealthyHost: false });
          await this.ready(record, profile, provider);
          this.pendingHostUpgrades.delete(id);
        }, async () => {});
      }, "upkeep");
    }
  }
  private async maintain() {
    if (this.closed || this.controller.signal.aborted) return;
    this.checkNativeUpdate();
    for (const { value: record } of this.store.entries<Binding>(collection)) {
      if (
        record.phase !== "ready" ||
        !record.ref ||
        this.jobs.has(record.agentId)
      )
        continue;
      const configured = this.options.profiles.find((p) => p.id === record.profileId)?.idlePauseSeconds;
      const idle = process.env.MAU_DEMAND_TOKEN ? 600 : configured;
      if (!this.activity.has(record.agentId)) this.activity.set(record.agentId, Date.now());
      if (idle && !this.sshActive.has(record.agentId) && Date.now() - this.activity.get(record.agentId)! >= idle * 1000) {
        this.launch(
          record,
          async () => {
            try {
              await this.lifecycle(this.service.agent(record.agentId).owner, record, "sleep");
            } catch (error) {
              // Active or unresolved runs count as activity; try again after another idle window.
              if (!(error instanceof WorkError && error.message === "agent_has_active_or_unknown_run")) throw error;
              this.activity.set(record.agentId, Date.now());
            }
          },
          "upkeep",
        );
        continue;
      }
      this.launch(
        record,
        async () => {
          const profile = this.profile(record),
            provider = await this.provider(record),
            id = record.ref!.id;
          let state: string;
          try {
            state = (await provider.info(id)).state;
            if (state === "running") {
              await provider.setTimeout(id, profile.lifetimeSeconds);
            }
          } catch (error) {
            const failures = (this.renewalFailures.get(record.agentId) ?? 0) + 1;
            this.renewalFailures.set(record.agentId, failures);
            if (failures < renewalAttempts) return;
            throw error;
          }
          this.renewalFailures.delete(record.agentId);
          if (state !== "running")
            throw new WorkError("environment_not_running_resume_required", 409);
        },
        "upkeep",
      );
    }
  }
  /**
   * Destroy every environment an Agent still has (current, retained previous, retired) before its
   * identity is deleted. Records already `deleted` were confirmed by the provider and are skipped.
   * A retained or retired record whose provider is no longer configured cannot be managed and is
   * recorded as gone; the current environment must always be confirmed by its provider. A partner in a shared
   * environment has none of its own and leaves that environment as it is; an Agent whose environment is shared is
   * not removed.
   */
  async removeAgent(owner: string, agentId: string) {
    this.assertOpen();
    this.service.owned(agentId, owner);
    if (this.sharedBinding(agentId)) return;
    this.assertUnshared(agentId);
    if (this.jobs.has(agentId) || this.sshActive.has(agentId) || this.sshPreparing.has(agentId))
      throw new WorkError("environment_operation_running", 409);
    let release!: () => void;
    this.jobs.set(agentId, { kind: "retirement", promise: new Promise<void>((r) => { release = r; }) });
    try {
      let current = this.binding(agentId);
      if (current?.previous && current.previous.phase !== "deleted") {
        const error = await this.destroyCloud(current.previous, true);
        current = { ...current, previous: { ...current.previous, phase: "deleted", ...(error ? { error } : {}) } };
        this.save(current);
      }
      for (const { id, value } of this.store.entries<Binding>("retired_environments")) {
        if (value.agentId !== agentId || value.phase === "deleted") continue;
        const error = await this.destroyCloud(value, true);
        this.assertLease();
        this.store.set("retired_environments", id, { ...value, phase: "deleted", ...(error ? { error } : {}), updatedAt: new Date().toISOString() });
      }
      if (current && current.phase !== "deleted") {
        const record = current;
        // Quiesce delivery and reject active work, but do not rebuild the runtime afterwards: the
        // Agent is being deleted and a rebuild can fail once its environment is gone.
        await this.service.configureRuntime(agentId, async () => {
          record.phase = "deleting"; delete record.error; this.save(record);
          await this.destroyCloud(record, false);
          record.phase = "deleted"; this.save(record);
          return undefined;
        }, async (agent, connector) => {
          record.phase = "needs_action"; record.error = "environment_lifecycle_unconfirmed"; this.save(record);
          try { return await this.configuration.factory(agent, connector); }
          catch (error) { logUnexpected("mau.environment_runtime_restore_failed", agentId, error); return undefined; }
        });
      }
    } catch (error) {
      if (error instanceof WorkError) throw error;
      logUnexpected("mau.environment_delete_failed", agentId, error);
      throw new WorkError("environment_delete_failed", 502);
    } finally {
      this.jobs.delete(agentId);
      release();
    }
  }
  /**
   * Destroy one record's cloud resource unless the provider confirms it is missing. Returns
   * `provider_not_configured` when a non-current record's provider was removed from configuration.
   */
  private async destroyCloud(record: Binding, retained: boolean): Promise<string | undefined> {
    const provider = await this.configuredProvider(record);
    if (!provider) {
      if (retained) return "provider_not_configured";
      throw new WorkError("environment_provider_unavailable", 503);
    }
    let id = record.ref?.id;
    if (!id) {
      const found = await provider.list({ "mau-operation": record.operationId });
      if (found.length > 1) throw new WorkError("environment_creation_requires_operator_reconciliation", 409);
      id = found[0]?.id;
    }
    if (id && (await provider.info(id)).state !== "missing") await provider.destroy(id);
    return undefined;
  }
  /** The record's provider, or undefined when the loaded configuration does not define its ID. */
  private async configuredProvider(record: Binding) {
    this.manager ??= this.load ? this.load() : this.importManager();
    let manager: Environments;
    try { manager = await this.manager; }
    catch { this.manager = undefined; throw new WorkError("environment_provider_unavailable", 503); }
    try { return manager.provider(record.provider); }
    catch (error) {
      if ((error as { code?: unknown })?.code === "unknown_provider") return undefined;
      throw new WorkError("environment_provider_unavailable", 503);
    }
  }
  /** Remove an Agent's environment records and tokens once Router has deleted the Agent. */
  forgetAgent(agentId: string) {
    this.assertLease();
    this.store.transaction(() => {
      for (const name of [collection, shared, duties, permissions]) this.store.delete(name, agentId);
      for (const { id, value } of this.store.entries<Binding>("retired_environments"))
        if (value.agentId === agentId) this.store.delete("retired_environments", id);
    });
    rmSync(join(this.directory, "agents", agentId), { recursive: true, force: true });
    this.pendingHostUpgrades.delete(agentId);
    for (const map of [this.activity, this.renewalFailures]) map.delete(agentId);
  }
  async close(mode: "restart" | "stop" = "stop") {
    this.closed = true;
    this.abortCoordinator();
    await Promise.allSettled(this.sshPreparing.values());
    await Promise.allSettled([...this.jobs.values()].map(job => job.promise));
    try {
      if (this.options.execution === "native" && this.store.lease.current()?.owner === this.lease &&
          (this.manager || lstatSync(this.options.configFile, { throwIfNoEntry: false })?.isFile())) {
        const manager = await (this.manager ?? this.importManager());
        await manager.provider("native").closeWorkloads?.(mode);
      }
    } finally {
      this.store.releaseLease(this.lease);
      this.store.close();
    }
  }
}
