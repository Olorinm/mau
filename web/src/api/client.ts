import { request, type PartnerRef } from "./http";

// Shapes follow Mau /_mau/v1 and Router /_agent-router/v1 on their pinned revisions.
export type EnvironmentState =
  | "unconfigured" | "creating" | "starting" | "ready" | "pausing" | "paused"
  | "sleeping" | "resuming" | "deleting" | "deleted" | "needs_action";
export interface EnvironmentView {
  execution?: "native";
  state: EnvironmentState;
  busy: boolean;
  operationId?: string;
  profileId?: string;
  updatedAt?: string;
  error?: string;
  /** The partner whose environment this one runs in; it has no environment of its own. */
  sharedFrom?: string;
  /** The partners running in this partner's environment. */
  sharedBy?: string[];
}
export type ChannelKind = "feishu" | "weixin" | "telegram" | "grove-mail";
export type NativePermissionMode = "ask" | "auto" | "bypass";
export type PermissionMode = "default" | NativePermissionMode;
export type KernelPermissionModes = Record<string, NativePermissionMode[]>;
export interface AgentSummary {
  agent: { id: string; owner: string; name: string; address: string; createdAt: string; status: "provisioning" | "active" };
  host: { runtimeId: string } | null;
  /** Kinds this console does not connect (push, web, room) are listed by the server too. */
  connections: Array<{ id: string; kind: ChannelKind | "bark" | "web" | "room" }>;
  /** One line saying what the partner is responsible for; fixed when it is created. */
  duty: string | null;
  /** The pixel figure the owner chose for it; null: the one its id gives. */
  figure?: string | null;
  /** The kernel the partner itself runs on; partners in one environment can run on different ones. */
  kernel: string | null;
  /** Permission mode for managed partners: `default` asks per runtime policy; `bypass` skips native command/file approvals. */
  permissionMode?: PermissionMode | null;
  contextReported?: boolean;
  permissionSemantics?: string | null;
  environment: EnvironmentView | null;
  /** `external`: it runs on the owner's own computer, which pairs with it; it has no environment. */
  kind: "managed" | "external";
  connection?: DeviceConnection;
  partnerSessions?: boolean;
  canDiscuss?: boolean;
  device?: DeviceView | null;
  /** When the partner was dismissed: it keeps its conversation and memory, and is not listed until it is restored. */
  dismissed?: string | null;
}
export type DeviceConnection = "pairing" | "online" | "offline";
/** The computer paired with a partner that runs on it. */
export interface PartnerFileSettings {
  receive: boolean;
  send: boolean;
  binary: string[];
  guarded: boolean;
}
export type PartnerFileChange = { receive: boolean } | { send: boolean; binary?: string[] };
export interface DeviceView { id: string; name: string; platform: string; kernel: string; online: boolean; pairedAt: string; lastOnlineAt: string | null }
/** A pairing code and the command that uses it on the computer; the server shows a code only when it makes one. */
export interface Pairing { code: string; expiresAt: string; command: string }
/** A partner as it works with the others: who recruited it and what waits at it. */
export interface PartnerView {
  id: string; name: string; duty: string | null; status: string; external?: boolean;
  kernel: string | null; permissionMode?: PermissionMode | null; model: string | null; effort: string | null; lastActivityAt: string | null;
  /** Messages of other partners it has not answered yet, and its operations that wait for the owner's approval. */
  waiting: { messages: number; approvals: number };
  sharesEnvironmentOf?: string; recruitedBy?: PartnerRef; recruitedAt?: string; dismissedAt?: string;
}
export type UsageFields = Record<"input" | "cached" | "cacheWrite" | "output", number>;
export interface UsageSummary extends UsageFields {
  known: UsageFields;
  measured: boolean;
  coverage: Record<"complete" | "partial" | "missing" | "failed" | "pending", number>;
  pricing: { amount: number | null; priced: number; unpriced: number; reported: number; catalog: number };
}
export interface ModelUsage extends UsageSummary { model: string | null; provider: string | null }
export type UsageRange = "24h" | "7d" | "30d" | {from:string; to:string};
export interface UsageReport {
  from?: number; to?: number; granularity?: "hour" | "day";
  now: number; local: boolean; priceDate?: number; checkedAt?: number;
  total: UsageSummary & { turns: number; durationMs: number | null };
  team: UsageSummary & { turns: number; durationMs: number | null };
  buckets: { at: number; input: number; observed: boolean; partial: boolean; team?: UsageSummary; external?: UsageSummary; models?: ModelUsage[]; externalModels?: ModelUsage[] }[];
  agents: (UsageSummary & { agentId: string; name?: string; models: ModelUsage[] })[];
  topics: { agentId: string; name?: string; title?: string; main: boolean; peak: number }[];
  tools: (UsageSummary & { source: string; state: string; files: number; bad: number; checkedAt: number; models: ModelUsage[] })[];
  models: ModelUsage[];
}
export interface SessionUsage extends UsageSummary {
  durationMs: number | null; context?: number; capacity?: number;
}
/**
 * A session a partner works in beside its conversation with the owner: a thread. The owner opened it (`startedBy.id`
 * is empty), the partner opened it itself, or another partner sent the work. `chatId` is the chat its events are read from.
 */
export type LiveRound = import("./ledger").DiscussionRound & { members: (PartnerRef & { messageId: string })[] };
export interface ThreadLink { agentId: string; sessionId: string; chatId: string; title?: string }
export interface ThreadHit { id: string; agentId: string; title: string; archived?: boolean; hidden?: boolean }
export type Schedule = { type: "once"; at: string } | { type: "interval"; minutes: number } | { type: "daily"; at: string }
  | { type: "weekly"; weekday: number; at: string } | { type: "monthly"; day: number; at: string };
export type ScheduleSummary = { ruleId: string; status: "active" | "paused" | "authorization_required" | "completed"; schedule: Schedule };
export interface RuleInput {
  agentId: string; targetSessionId: string; name: string; goal: string; timeZone: string; schedule: Schedule;
  status: ScheduleSummary["status"]; notifications: "changes" | "always" | "none";
  session: { type: "rule" | "fresh" } | { type: "conversation"; sessionId: string; idleOnly: boolean };
  execution: { type: "agent" } | { type: "direct"; message: string };
  allowSessionSearch?: boolean; allowPartners?: "auto" | false | string[];
  maxRunsPerDay?: number;
}
export interface Rule extends RuleInput {
  id: string; version: number; owner: string; nextAt: string; activeRun?: string; createdAt: string; updatedAt: string;
}
export interface Collaboration { rounds: number; replies: { round: number; name: string; summary: string }[] }
export interface PartnerThread {
  schedules?: ScheduleSummary[];
  pendingApproval?: boolean;
  sourceEventId?: string;
  discussion?: LiveRound;
  discussions?: LiveRound[];
  usage?: SessionUsage;
  id: string; chatId: string; title: string; startedBy: PartnerRef; createdAt: string; lastAt: string; turns: number; tokens?: number;
  working: boolean; waitingForPartner?: boolean; autoTitle?: boolean;
  /** The owner's last words in it: what the owner remembers it by. */
  ownerLast?: string;
  /** A partner's work runs in it, or the owner wrote in it within two hours: shown under its partner in the list, as is one with a reply running, a card waiting or something unread. */
  hot?: boolean;
  archived?: boolean;
  /** The threads this one sent work to, and the one it was sent from. */
  delegated?: Array<ThreadLink & { active?: { messageId: string; createdAt: string }[] }>;
  parent?: ThreadLink;
}
/** Where a new partner runs: in an environment of its own, in another partner's (on its main kernel unless one is named), or on the owner's computer. */
export type NewPartnerEnvironment = { profileId: string; permissionMode?: PermissionMode } | { shareWith: string; kernel?: string; permissionMode?: PermissionMode } | { kind: "external" };
/** A partner another one can run in the environment of: it has its own, not destroyed. Sharing does not chain. */
export const canShareEnvironment = ({ environment }: AgentSummary) =>
  !!environment && !environment.sharedFrom && !["deleting", "deleted"].includes(environment.state);
/** `kernels` are the kernels a partner in an environment of this profile can run on, its main one (`kernel`) first. */
export interface EnvironmentProfile { id: string; label: string; kernel: string; kernels: string[]; permissionModes?: KernelPermissionModes }
/** A partner's memory: one document (MEMORY.md) of entries. */
export interface MemoryFile { file: string; entries: string[]; usage: { used: number; limit: number } }
/** Entries of the memory are separated by this line; the server stores and counts them joined with it. */
export const memoryDelimiter = "\n§\n";
/** One entry as a change of the memory left it. */
export type MemoryChange = { action: "add"; text: string } | { action: "replace"; before: string; after: string } | { action: "remove"; text: string; index: number };
/**
 * One change of a partner's memory. `origin` is `owner` for the owner's own turns, edits and undos; `source` names the
 * partners whose message or results the turn was handling. `unseen`: not the owner's, and newer than the owner last saw.
 */
export interface MemoryMutation {
  id: string; seq: number; at: string; origin: "owner" | "delegation";
  source?: { kind: "message" | "result"; partners: Array<{ id: string; name: string }> };
  changes: MemoryChange[]; undoOf?: string; undoneAt?: string; unseen: boolean;
}
export type MemoryOperation = { action: "add"; content: string } | { action: "remove"; old_text: string } | { action: "replace"; old_text: string; content: string };
/** An app the owner can open: `url` and `icon` are https addresses or paths of this origin. */
export interface AppSummary { id: string; name: string; url: string; icon?: string }
export type MailProvider = "gmail" | "netease" | "qq" | "custom";
type MailServer = { host: string; port: number };
type Mailbox = { provider: MailProvider; email: string; imap?: MailServer; smtp?: MailServer };
export type RemoteServer = { endpoint: string; auth: "bearer" | "oauth"; authorizationOrigin?: string; readOnlyTools: string[]; scopes?: string[] };
export interface ConnectorAccountState {
  state: "connected" | "authorization_required" | "authorization_pending" | "expired" | "disconnected" | "needs_setup" | "needs_attention";
  verification: "oauth" | "provider" | "none";
  scopes: string[];
  /** Why it expired or needs setup, e.g. `refresh_token_expired`, `application_not_provided`. */
  reason?: string;
  authorizationUrl?: string;
  expiresAt?: string;
}
export interface ConnectorAccount extends ConnectorAccountState {
  managed?: boolean; mailbox?: Mailbox; remote?: RemoteServer;
  id: string; kind: string; label: string; assignedAgents?: string[]; permission?: "read-only";
  /** Acts as the owner; usable only in the owner's private conversation. */
  usage?: "owner_private";
  /** The authorized provider account, when the connector reports it. */
  account?: { email?: string; name?: string } }
export type PolicySetting = "allow" | "ask" | "deny";
export interface PolicyOperation {
  id: string; label: string; labelZh: string;
  risk: "read" | "write" | "destructive";
  setting: PolicySetting; default: PolicySetting;
  available: boolean;
  unavailableReason?: "scope_required" | "not_supported";
  /** Whether connecting again with this operation's scope can make it available (添加). */
  grantable?: boolean;
}
export interface PolicyGroup { id: string; label: string; labelZh: string; operations: PolicyOperation[] }
/** Per-operation permissions of one connector account. */
export interface ConnectorPolicy { groups: PolicyGroup[]; background?: PolicyOperation[] }
export type WebAccess = "direct" | "ask";
/** A browser connection's site permissions: whether new sites open directly or ask first, and the sites always allowed. */
export interface SiteAccess { webAccess: WebAccess; sites: string[] }
export type EnvironmentAction = "pause" | "resume" | "destroy" | "reconcile";

export interface ConnectionJob {
  id: string;
  kind: "feishu" | "weixin" | "telegram";
  state: "starting" | "binding" | "waiting" | "application" | "telegram_pairing" | "pairing" | "ready" | "failed";
  expiresAt: string;
  url?: string;
  error?: string;
  recovery?: { action: "retry" | "retry_binding" | "authorize_existing_app"; appId?: string; domain: "feishu" | "lark" };
}
export type ConnectionRequest =
  | { kind: "feishu"; appId?: string; domain: "feishu" | "lark" }
  | { kind: "weixin" }
  | { kind: "telegram"; token: string }
  | { kind: "grove-mail"; serviceId: string; inboxId: string; apiKey: string; ownerEmail: string };
export interface ModelSettings {
  kernel?: string;
  defaultModel?: string;
  models: Array<{ id: string; label: string; description?: string; efforts: string[]; defaultEffort?: string;
    speeds?: Array<{ id: string }>; defaultSpeed?: string }>;
  efforts: string[];
  selection: { model?: string; effort?: string; speed?: string };
  unavailable?: ModelSettings["selection"];
  source: "live" | "saved" | "none";
}
export interface CheckResult {
  agentId: string;
  connectionId?: string;
  kind: string;
  status: "verified" | "needs_action" | "not_verified";
  detail: string;
}

const mau = "/_mau/v1", router = "/_agent-router/v1";
const agent = (id: string) => `/agents/${encodeURIComponent(id)}`;

export function mauApi(token: string) {
  const rules = mau + "/proactive", rulePath = (id: string) => rules + "/" + encodeURIComponent(id);
  return {
    rules: () => request<{ data: Rule[] }>(rules, { token }),
    rule: (id: string) => request<Rule>(rulePath(id), { token }),
    ruleStatus: () => request<{ data: { id: string; execution?: string; delivery?: string }[] }>(rules + "?summary=1", { token }),
    createRule: (body: RuleInput) => request<Rule>(rules, { token, body }),
    updateRule: (id: string, expectedVersion: number, rule: RuleInput) =>
      request<Rule>(rulePath(id), { token, method: "PUT", body: { rule, expectedVersion } }),
    ruleState: (id: string, status: "active" | "paused") => request<Rule>(rulePath(id) + "/state", { token, body: { status } }),
    ruleLimit: (id: string, expectedVersion: number, maxRunsPerDay: number) =>
      request<Rule>(rulePath(id) + "/limit", { token, body: { expectedVersion, maxRunsPerDay } }),
    runRule: (id: string) => request(rulePath(id) + "/run", { token, body: { requestId: crypto.randomUUID() } }),
    cancelRule: (id: string) => request(rulePath(id) + "/cancel", { token, body: {} }),
    deleteRule: (id: string) => request(rulePath(id), { token, method: "DELETE" }),
    ruleRuns: (id: string) => request<{ data: { id: string; status: string; createdAt: string; completedAt?: string; result?: { summary: string }; collaboration?: Collaboration }[]; notifications: { runId: string; status: string; text: string }[] }>(rulePath(id) + "/runs", { token }),
    usage: (range: UsageRange, scope: "mau" | "all") => {
      const query = new URLSearchParams(typeof range === "string" ? {range, scope} : {range:"custom", scope, ...range});
      return request<UsageReport>(mau + "/usage?" + query, { token, timeoutMs: 120_000 });
    },
    account: () => request<{ owner: string }>(mau + "/account", { token }),
    /** The owner's apps. `configured` is false while the deployment has no app service. */
    apps: () => request<{ configured: boolean; data: AppSummary[] }>(mau + "/apps", { token }),
    addServer: (body: RemoteServer & { label: string; token?: string; replace?: string }) =>
      request<{ id: string }>(mau + "/remote-servers", { token, body, timeoutMs: 75_000, replay: false }),
    bindMailbox: (body: Mailbox & { password: string; replace?: string }) =>
      request<{ id: string }>(mau + "/mailboxes", { token, body, timeoutMs: 75_000, replay: false }),
    connectorGrant: (agentId: string, connection: string, enabled: boolean) =>
      request<{ connections: string[] }>(mau + agent(agentId) + "/connectors/" + encodeURIComponent(connection), { token, method: "PUT", body: { enabled } }),
    connectorAccounts: () => request<{ configured: boolean; reason?: string; managedKinds?: ("mail" | "remote")[]; data: ConnectorAccount[] }>(mau + "/connector-accounts", { token, timeoutMs: 95_000 }),
    /** Unified 飞书 entry: give the Agent's Feishu chat app to the owner's Feishu connection (no second app or QR). */
    feishuApplication: (id: string, agentId: string) => request<ConnectorAccountState>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/feishu-application", { token, body: { agentId }, timeoutMs: 150_000 }),
    connectorAccountAction: (id: string, action: "check" | "connect" | "complete" | "disconnect") => request<ConnectorAccountState>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/" + action, { token, body: {}, credentials: "same-origin", timeoutMs: 150_000 }),
    /** Connect again asking for the scopes of these grantable operations (添加). Older servers refuse the body. */
    connectWithOperations: (id: string, operations: string[]) => request<ConnectorAccountState>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/connect", { token, body: { operations }, credentials: "same-origin", timeoutMs: 150_000 }),
    connectorPolicy: (id: string) => request<ConnectorPolicy>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/policy", { token }),
    updateConnectorPolicy: (id: string, settings: Record<string, PolicySetting>) => request<ConnectorPolicy>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/policy", { token, method: "PUT", body: { settings } }),
    connectorSiteAccess: (id: string) => request<SiteAccess>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/access", { token }),
    updateConnectorSiteAccess: (id: string, change: { webAccess: WebAccess } | { remove: string }) =>
      request<SiteAccess>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/access", { token, method: "PUT", body: change }),
    resetConnectorPolicy: (id: string) => request<ConnectorPolicy>(mau + "/connector-accounts/" + encodeURIComponent(id) + "/policy/reset", { token, body: {} }),
    workspace: (id:string,runId:string,path:string,save?:{content:string;revision:string})=>
      request<WorkspaceFile>(mau+agent(id)+"/workspace",{token,body:{runId,path,save}}),
    options: () => request<{ environments: EnvironmentProfile[] }>(mau + "/options", { token }),
    agents: () => request<{ data: AgentSummary[] }>(mau + "/agents", { token }).then((r) => r.data),
    agent: (id: string) => request<AgentSummary>(mau + agent(id), { token }),
    /** The partner's read-only AGENTS.md, including Mau's default rules when partner tools are enabled. */
    agentInstructions: (id: string) => request<{ text: string }>(mau + agent(id) + "/instructions", { token }),
    nativeCommands: (id: string) => request<{ commands: Array<{ name: string; description: string }> }>(mau + agent(id) + "/native/commands", { token }),
    kernels: (id: string, refresh: boolean) => request<{canOpenTerminal:boolean; kernels: {kernel:string; installed:boolean; auth:string; installCommand?:string}[]}>(
      mau + agent(id) + "/kernels" + (refresh ? "?refresh=1" : ""), { token }),
    openKernelTerminal: (kernel: string, install: boolean) =>
      request<void>(mau + "/starter-teams/login", { token, body: { kernel, ...(install ? { install: true } : {}) } }),
    switchKernel: (id: string, kernel: string) => request<{kernel:string; permissionMode:PermissionMode; permissionReset:boolean}>(
      mau + agent(id) + "/kernel", { token, body:{kernel}, timeoutMs:45000 }),
    permissionModes: (id: string) => request<KernelPermissionModes>(mau + agent(id) + "/permission-modes", { token }),
    /** Model, effort and speed choices for the partner's subsequent turns. */
    modelSettings: (id: string) => request<ModelSettings>(mau + agent(id) + "/model-settings", { token, timeoutMs: 45_000 }),
    selectModelSettings: (id: string, change: ModelSettings["selection"]) =>
      request<ModelSettings>(mau + agent(id) + "/model-settings", { token, method: "PUT", body: change, timeoutMs: 45_000 }),
    agentMemory: (id: string) => request<MemoryFile>(mau + agent(id) + "/memory", { token }),
    /** Applies the owner's changes to the memory, in order and all or none. */
    changeAgentMemory: (id: string, operations: MemoryOperation[]) =>
      request<unknown>(mau + agent(id) + "/memory", { token, body: { action: "batch", operations } }),
    /** The last changes of the partner's memory, newest first. */
    agentMemoryMutations: (id: string) => request<{ data: MemoryMutation[] }>(mau + agent(id) + "/memory/mutations", { token }).then((r) => r.data),
    /** The owner has seen the changes up to this one. */
    seenAgentMemoryMutations: (id: string, through: number) => request<{ seen: number }>(mau + agent(id) + "/memory/mutations/seen", { token, body: { through } }),
    /** Takes one change back; refused with `memory_undo_conflict` when the memory changed in that place since. */
    undoAgentMemoryMutation: (id: string, mutationId: string) =>
      request<unknown>(mau + agent(id) + "/memory/mutations/" + encodeURIComponent(mutationId) + "/undo", { token, body: {} }),
    /** With `shareWith` no environment is created and the partner is usable when the request returns; with `kind` the answer has its pairing code. */
    createAgent: (name: string, environment: NewPartnerEnvironment, duty?: string) =>
      request<AgentSummary & { pairing?: Pairing }>(mau + "/agents", { token, body: { name, ...environment, ...(duty ? { duty } : {}) } }),
    /** The owner's partners, dismissed ones included. */
    partners: () => request<{ data: PartnerView[] }>(mau + "/partners", { token }).then((r) => r.data),
    /** The sessions a partner works in beside its conversation with the owner, oldest first. */
    /**
     * A partner's threads: the ones that began last, oldest first, with the ones something happened in last (`active`);
     * or with `before` the ones that began before that thread. `earlier`: the thread to ask before for the page before this one.
     */
    findThreads: (params: { q: string } | { id: string }, before?: string) =>
      request<{ data: ThreadHit[]; earlier: string | null }>(mau + "/threads?" +
        new URLSearchParams({ ...params, limit: "20", ...(before ? { before } : {}) }), { token }),
    sessions: (id: string, page: { before?: string; limit?: number } = {}) =>
      request<{ mainSessionId: string; mainSchedules?: ScheduleSummary[]; mainUsage?: SessionUsage; data: PartnerThread[]; earlier: string | null; activeLimitReached?: boolean; active?: PartnerThread[] }>(mau + agent(id) + "/sessions"
        + (page.before ? `?before=${encodeURIComponent(page.before)}${page.limit ? `&limit=${page.limit}` : ""}` : ""), { token }),
    /** Open a thread with a partner as the owner, on a message when `quote` carries one. The same key is the same thread. */
    openSession: (id: string, body: { text: string; key: string; attachments?: string[]; quote?: { by: string; text: string; eventId?: string } }) =>
      request<{ id: string; chatId: string; title: string; eventId: string; turnId: string }>(mau + agent(id) + "/sessions", { token, body, replay: true }),
    archiveThread: (id: string, sessionId: string, archived: boolean) =>
      request<{ archived: boolean; readSeq?: number }>(mau + agent(id) + "/sessions/" + encodeURIComponent(sessionId) + "/archive", { token, body: { archived } }),
    /** Write in one of a partner's sessions as the owner. The same key is the same turn. */
    replyInSession: (id: string, sessionId: string, body: { text: string; key: string; attachments?: string[] }) =>
      request<{ eventId: string; turnId: string }>(mau + agent(id) + "/sessions/" + encodeURIComponent(sessionId) + "/messages", { token, body, replay: true }),
    /** Archive a partner (it keeps everything and leaves the roster), or bring it back. */
    editAgent: (id: string, change: { name?: string; duty?: string | null; permissionMode?: PermissionMode; figure?: string | null }) =>
      request<AgentSummary>(mau + agent(id), { token, method: "PATCH", body: change }),
    dismissAgent: (id: string) => request<AgentSummary>(mau + agent(id) + "/dismiss", { token, body: {} }),
    restoreAgent: (id: string) => request<AgentSummary>(mau + agent(id) + "/restore", { token, body: {} }),
    deleteAgent: (id: string) => request<null>(mau + agent(id), { token, method: "DELETE", timeoutMs: 300_000 }),
    partnerFiles: (id: string) => request<PartnerFileSettings>(mau + agent(id) + "/files", { token }),
    changePartnerFiles: (id: string, body: PartnerFileChange) =>
      request<PartnerFileSettings>(mau + agent(id) + "/files", { token, method: "PATCH", body }),
    /** A new pairing code; the computer that pairs with it replaces the one paired before. */
    pairDevice: (id: string) => request<Pairing>(mau + agent(id) + "/device/pair", { token, body: {} }),
    unpairDevice: (id: string) => request<null>(mau + agent(id) + "/device", { token, method: "DELETE" }),
    environment: (id: string) => request<EnvironmentView>(mau + agent(id) + "/environment", { token }),
    createEnvironment: (id: string, profileId: string) =>
      request<EnvironmentView>(mau + agent(id) + "/environment", { token, body: { profileId } }),
    environmentAction: (id: string, action: EnvironmentAction) =>
      request<EnvironmentView>(mau + agent(id) + "/environment/" + action, { token, body: {} }),
  };
}

export function routerApi(token: string) {
  return {
    connectionOptions: () => request<{ mailServices: Array<{ id: string; label: string }> }>(router + "/connection-options", { token }),
    connect: (id: string, body: ConnectionRequest) =>
      request<ConnectionJob | Omit<AgentSummary, "environment" | "duty" | "kernel">>(router + agent(id) + "/connections", { token, body }),
    jobs: (id: string) => request<{ data: ConnectionJob[] }>(router + agent(id) + "/connection-jobs", { token }).then((r) => r.data),
    job: (id: string, jobId: string) =>
      request<ConnectionJob>(router + agent(id) + "/connection-jobs/" + encodeURIComponent(jobId), { token }),
    pair: (id: string, jobId: string, code: string) =>
      request<null>(router + agent(id) + "/connection-jobs/" + encodeURIComponent(jobId) + "/pairing", { token, body: { code } }),
    check: (id: string) => request<{ checks: CheckResult[] }>(router + agent(id) + "/check", { token, body: {} }).then((r) => r.checks),
  };
}

export const isJob = (value: unknown): value is ConnectionJob =>
  typeof value === "object" && value !== null && "state" in value && "expiresAt" in value;

/** Only Host-backed text has a revision and can be saved. */
export type WorkspaceFile =
  | { content: string; revision: string; localPath?: string }
  | { content: string; readOnly: true; localPath: string }
  | { localPath: string; preview: null; reason: "too_large" | "not_text" | "missing" | "sensitive" | "outside" };
