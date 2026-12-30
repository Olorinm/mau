import { modelCatalog, resultPage, resultRead, toolFailure, visibleResult } from "./tool-output.js";
import { toolSchema } from "./tool-schema.js";
import { callPending, Settlements, transition } from "./owner-questions.js";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import type { ScheduledMemoryContext } from "./partner-context.js";
import { z } from "zod";
import { ChannelHttpError, HttpAgentHost, RouterError, type HostPort, type ServiceHttp, type HostTool, type HostCall } from "@agent-router/server";
import { FeishuBotReader, feishuBotReaderSchema } from "@olorinm/agent-connectors/feishu-bot-reader";
import { CloudflareReadClient, cloudflareReadSchema } from "@olorinm/agent-connectors/cloudflare-read-client";
import { DurableStore } from "./store.js";
import { ConnectedApps, connectedAppDefinition, connectedAppInput, browserToolName, type ConnectedAppReader } from "./connected-apps.js";
import { APPROVAL_PREFIX, closeRunApprovals, ConnectorApprovals, type ApprovalDesk, type ApprovalPort } from "./connector-approvals.js";
import { IMAGE_ITEMS, RelayError, SITE_CHOICES, agentCatalog, browserTool, saveWorkspaceFile, finishBrowser, handoffCardInput, prepareBrowser, scrub, siteAnswer, siteCardInput, siteDenied,
  siteRequired, siteUnavailableHere, type Handoff, type SandboxFiles } from "./browser-relay.js";
import { scheduledTool, validAdmission, type RunAdmission, type AdmissionValidator } from "./run-admission.js";
import { discussionQuestion } from "./partner-text.js";
import { ownerPrivateRefusal, OWNER_PRIVATE_ONLY, type OwnerPrivatePolicy } from "./owner-private.js";

/** A Feishu bot identity read on the server, directly or through the Cloudflare read broker. */
export const feishuBotReadersSchema = z.array(z.union([feishuBotReaderSchema.extend({
  agentId: z.uuid(), owner: z.string().min(1),
}).strict(), cloudflareReadSchema])).max(100).default([]);

/** Compose trusted tools with Host's native dynamic-tool protocol; no credential goes to Host. */
const feishuInput = z.object({ args: z.array(z.string().max(100_000)).min(1).max(100) }).strict();
const feishuDefinition = { name: "feishu_bot_read", timeoutMs: 90_000,
  description: "Read Feishu resources using the existing bot's permissions through the server-side official CLI. Start with args=[\"skills\",\"read\",\"lark-shared\"] and the relevant domain skill, or args=[\"--help\"]. Inspect a command with args=[\"schema\",\"drive files list\"]. Avoid the full schema catalog. Pass args without the executable, --as, --profile, shell syntax or local paths. Writes are refused. Sending replies/files in the current conversation uses the separate channel tool.",
  inputSchema: toolSchema(feishuInput) };
type BotReader = Pick<FeishuBotReader, "read">;
// Older Codex threads may still offer removed dynamic tools.
// Answer those calls at once instead of leaving them pending until Host's deadline.
const sameTool = (definition: Pick<HostTool, "name" | "namespace">, call: HostCall) =>
  definition.name === call.name && (definition.namespace ?? null) === (call.namespace ?? null);
/** What the product grants a turn that a partner's message started, beyond its tool grants. */
export interface PartnerAuthority {
  /** Connected-app writes can ask the owner, as in the owner's turn the message came from. */
  write: boolean;
  /** Where the owner is asked when the turn itself has no owner conversation to ask in. */
  approvals?: ApprovalDesk;
  /** The tool whose delivery the turn's input is: a kernel that takes tool output is given the input under this name. */
  tool: string;
}
export interface PartnerTools {
  definitions: NonNullable<Parameters<HostPort["start"]>[0]["tools"]>;
  context(admission: RunAdmission, input: string, sessionKey?: string): unknown;
  sourceCall?(admission: RunAdmission, key: string, result?: unknown, source?: string): void;
  scheduleId?(admission: RunAdmission): string | undefined;
  liveMemory?(admission: RunAdmission, sessionKey: string): { frozen: string; revision: string; text: string } | Promise<{ frozen: string; revision: string; text: string } | undefined> | undefined;
  scheduledContext?(admission: RunAdmission): ScheduledMemoryContext | Promise<ScheduledMemoryContext> | undefined;
  /**
   * Roster changes and session continuation. `tools` names the session's original product tools.
   */
  turnContext?(admission: RunAdmission, sessionId: string, tools: string[]): Promise<Record<string, unknown>>;
  inheritMemory?(source: string, target: string): void;
  acknowledgeRoster?(session: string, digest?: string): void;
  inheritRoster?(source: string, target: string): void;
  /** Defined only for a turn a partner's message started: one that handles the message, or one that hands its result over. */
  authority?(admission: RunAdmission): PartnerAuthority | undefined;
  /** Every run seen at the Host, running or ended. */
  observe?(run: { id: string; status: string }): void;
  /** Finish a requested session transfer before Router can dispatch the next owner input. */
  finish?(admission: RunAdmission, completed: boolean): Promise<void>;
  /** The result of a call of one of these tools has reached the Host. */
  delivered?(name: string, admission: RunAdmission, callId: string): void;
  execute(name: string, input: unknown, admission: RunAdmission, callId: string, runId: string): Promise<unknown>;
}
type CurrentInstructions = (base: string, catalog: readonly HostTool[]) => string;
export class BusinessTools {
  private readonly readers = new Map<string, { owner: string; reader: BotReader }>();
  private admissionValidator?: AdmissionValidator;
  private partnerTools?: (agentId: string, owner: string) => PartnerTools;
  private completed?: (input: CompletedPartnerTurn) => void;
  private approvals?: ApprovalPort;
  private employeeDesk?: (agentId: string, owner: string, scheduled: boolean) => ApprovalDesk | undefined;
  private files?: (agentId: string, binding: string) => Promise<SandboxFiles>;
  private sites?: SitePort;
  constructor(options: z.input<typeof feishuBotReadersSchema>, base: string, private readonly store: DurableStore, private readonly apps?: ConnectedApps) {
    for (const entry of feishuBotReadersSchema.parse(options)) {
      const { agentId, owner } = entry;
      if (this.readers.has(agentId)) throw new Error("duplicate_business_tool_agent");
      if ("mode" in entry) {
        const client = new CloudflareReadClient({ ...entry, tokenFile: resolve(base, entry.tokenFile) });
        this.readers.set(agentId, { owner, reader: { read: args => client.read(args) } });
        continue;
      }
      const { agentId: _agentId, owner: _owner, ...settings } = entry;
      this.readers.set(agentId, { owner, reader: new FeishuBotReader({ ...settings,
        appSecretFile: resolve(base, settings.appSecretFile), directory: resolve(base, settings.directory) }) });
    }
  }
  setAdmissionValidator(validate: AdmissionValidator) { this.admissionValidator = validate; }
  setPartnerTools(provider: (agentId: string, owner: string) => PartnerTools) { this.partnerTools = provider; }
  onCompleted(callback: (input: CompletedPartnerTurn) => void) { this.completed = callback; }
  /** Only a component holding the authority key may present connector writes; without it every caller stays read-only. */
  setApprovals(port: ApprovalPort) { this.approvals = port; }
  setEmployeeDesk(desk: NonNullable<BusinessTools["employeeDesk"]>) { this.employeeDesk = desk; }
  setSandboxFiles(files: (agentId: string, binding: string) => Promise<SandboxFiles>) { this.files = files; }
  /** Only a component holding the authority key can record the owner's answer on a site card; without it no turn can ask. */
  setSites(port: SitePort) { this.sites = port; }
  private ownerPrivate?: OwnerPrivatePolicy;
  /** Owner-identity connections are admitted only in the owner's private conversation. */
  setOwnerPrivate(policy: OwnerPrivatePolicy) { this.ownerPrivate = policy; }
  private skills?: (agentId: string, owner: string, binding: string) => Promise<unknown>;
  /** The connectors' skills and CLI commands are brought into the environment before a run starts. */
  setSkills(sync: (agentId: string, owner: string, binding: string) => Promise<unknown>) { this.skills = sync; }
  host(agentId: string, owner: string, binding: string, http: ServiceHttp, instructions?: CurrentInstructions, permission?: () => string): HostPort {
    const entry = this.readers.get(agentId);
    const bot = entry?.owner === owner ? entry.reader : undefined, appReader = this.apps?.reader(agentId, owner);
    const partner = this.partnerTools?.(agentId, owner);
    const skills = this.skills, prepare = skills && (() => skills(agentId, owner, binding));
    if (!bot && !appReader && !partner) {
      const host = new SandboxHost(http);
      host.currentInstructions = instructions;
      host.permission = permission;
      if (prepare) host.beforeStart = prepare;
      return host;
    }
    const files = this.files;
    const host = new BusinessHost(http, bot, this.store, `${agentId}:${binding}`, appReader,
      { agentId, owner, validate: admission => this.admissionValidator?.(admission) ?? true }, partner, this.completed,
      appReader ? {
        ...(this.employeeDesk ? { employeeDesk: (scheduled: boolean) => this.employeeDesk!(agentId, owner, scheduled) } : {}),
        connections: () => this.apps!.connections(agentId, owner), browser: () => this.apps!.browser(agentId, owner),
        ...(this.approvals && this.apps!.writable ? { approvals: this.approvals } : {}),
        ...(this.sites ? { sites: this.sites } : {}),
        ...(this.ownerPrivate ? { ownerPrivate: this.ownerPrivate } : {}),
        ...(files ? { files: () => files(agentId, binding) } : {}) } : undefined);
    host.currentInstructions = instructions;
    host.permission = permission;
    if (prepare) host.beforeStart = prepare;
    return host;
  }
}
export interface CompletedPartnerTurn { outcome?:string; createdAt?: number; finishedAt?: number; admission: RunAdmission; runId: string; sessionId: string; sessionKey: string; input: string; inputRole?: "user" | "tool"; answer: string; }
/** Records a site the owner allowed for a browser connection: always, or with `task` for that conversation only. */
export interface SitePort { allowSite(owner: string, connection: string, site: string, task?: string): Promise<void>; }
/**
 * A browser command waiting for the owner's answer about a site. `open` has its card up; `decided` holds the answer;
 * `running` means the permission is being recorded and the command run again, which is never done twice; `closed`
 * is done.
 */
interface SiteRequest {
  desk?: string; status: "open" | "decided" | "running" | "closed"; choice?: "task" | "always" | "deny";
  runId: string; callId: string; deadlineAt: string | null; owner: string; agentId: string; connections: string[];
  connection: string; site: string; command: string; task: string;
  name: string; arguments: Record<string, unknown>; scope?: { connections: string[]; operations?: string[] | undefined }; write: boolean;
}
/** Product-side extras for connected apps: owner write approvals and the browser workspace relay. */
interface ConnectedAppHosting {
  /** The connections the Agent can use now, and the browser ones among them: read on every use, as the owner can change them. */
  employeeDesk?: (scheduled: boolean) => ApprovalDesk | undefined;
  connections(): string[];
  browser(): string[];
  approvals?: ApprovalPort;
  sites?: SitePort;
  files?: () => Promise<SandboxFiles>;
  ownerPrivate?: OwnerPrivatePolicy;
}
export function toolEnvelope(body: unknown, text = JSON.stringify(body), images: string[] = []) {
  return { success: !(body as any)?.isError && !["failed", "uncertain", "unconfirmed", "unknown"].includes((body as any)?.status),
      contentItems: [{ type: "inputText" as const, text }, ...images.map(imageUrl => ({ type: "inputImage" as const, imageUrl }))] };
}
const WAITING = Symbol("approval_waiting");
const delivered = (admission: RunAdmission | undefined, toolOutput: unknown) => Boolean(toolOutput) || (admission !== undefined && admission.kind !== "owner");
const HANDOFF_PREFIX = "mau-handoff:";
const SITE_PREFIX = "mau-site:";
const handoffCancel = "取消接管";
// A structured single-choice question both Router's chat cards and the web console render with buttons.
const handoffMethod = "item/tool/requestUserInput";
/** Work that cannot ask the owner (a schedule) is refused an operation set to ask, with this explanation. */
const APPROVAL_UNAVAILABLE_HERE = "owner_approval_unavailable_here";
const approvalUnavailableHere = (refusal: Record<string, unknown>) => {
  const detail = z.object({ operation: z.string().max(100).nullable().optional(), label: z.string().max(200).optional() }).passthrough().safeParse(refusal.detail).data;
  return { status: "failed", error: APPROVAL_UNAVAILABLE_HERE, ...(detail?.operation ? { operation: detail.operation } : {}), ...(detail?.label ? { label: detail.label } : {}),
    message: "这个操作被设置为每次都要你批准，但定时任务这类后台任务无法向你弹出批准卡片，所以这里不能执行。",
    instruction: "The owner cannot approve here. Do not retry in this task; tell the owner it needs their approval in their own conversation, or that they can allow it in Mau's connector settings." };
};
const approvalRequired = z.object({ status: z.literal("approval_required"), operationId: z.string().min(1).max(64),
  expiresAt: z.string().nullable().optional() }).passthrough();
class SandboxHost extends HttpAgentHost {
  currentInstructions?: CurrentInstructions | undefined;
  permission?: (() => string) | undefined;
  beforeStart?: () => Promise<unknown>;
  override async start(input: Parameters<HostPort["start"]>[0]) {
    return this.submit({ ...input, instructions: this.currentInstructions?.(input.instructions, []) ?? input.instructions });
  }
  protected async submit(input: Parameters<HostPort["start"]>[0]) {
    await this.beforeStart?.().catch((error: unknown) => console.warn(JSON.stringify({ event: "agent_skills_sync_failed",
      error: error instanceof Error ? error.message : "unknown" })));
    const mode = this.permission?.();
    return super.start(mode && mode !== "default" ? { ...input, settings: { ...input.settings, permissionMode: mode } } : input);
  }
}

// A transient read failure must leave the last acknowledged revision intact.
async function optionalMemory<T>(read: () => T | Promise<T>): Promise<T | undefined> {
  try { return await read(); }
  catch { console.warn("Memory unavailable for this turn"); return undefined; }
}

export class BusinessHost extends SandboxHost {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly siteWork = new Settlements();
  private readonly approvals?: ConnectorApprovals;
  constructor(http: ServiceHttp, private readonly bot: BotReader | undefined,
    private readonly store: DurableStore, private readonly scope: string, private readonly appReader?: ConnectedAppReader,
    private readonly principal?: { agentId: string; owner: string; validate?: AdmissionValidator }, private readonly partner?: PartnerTools,
    private readonly completed?: (input: CompletedPartnerTurn) => void, private readonly apps?: ConnectedAppHosting) {
    super(http);
    if (apps?.approvals) this.approvals = new ConnectorApprovals(store, scope, apps.approvals, async (record, outcome) => {
      let value: unknown;
      try { value = await this.finishApp({ runId: record.runId, id: record.callId }, record.name, outcome); } catch { value = { status: "failed", error: "browser_relay_failed" }; }
      await this.resolveAppCall(record, value);
    });
  }
  /** Site and operation approvals both complete a previously pending scheduled source call. */
  private async resolveAppCall(record: { runId: string; callId: string }, value: unknown) {
    const receiptKey = `${this.scope}:${record.runId}:${record.callId}`;
    const receipt = this.store.get<{ hash: string; relay?: boolean }>("business_call_receipts", receiptKey);
    if (receipt) this.store.set("business_call_receipts", receiptKey, { hash: receipt.hash, relay: receipt.relay, result: value });
    const origin = this.store.get<{ admission?: RunAdmission }>("business_runs", `${this.scope}:${record.runId}`)?.admission;
    if (origin?.kind === "schedule") this.partner?.sourceCall?.(origin, receiptKey, value);
    await this.deliver(record.runId, record.callId, value, !!receipt?.relay, true, true);
  }
  override async start(input: Parameters<HostPort["start"]>[0] & { admission?: RunAdmission }) {
    const { admission: supplied, ...request } = input;
    const admission = this.admission(supplied);
    if (supplied && !admission) throw new RouterError("business_run_admission_invalid", 403);
    const requestId = input.requestKey ? `${this.scope}:${input.runtimeId}:${input.requestKey}` : undefined;
    const { sessionId, mode, input: text, inputItems, toolOutput, files, attachments } = request;
    const hash = createHash("sha256").update(JSON.stringify({ sessionId, mode, text, inputItems, toolOutput,
      files: files?.map(file => file.attachmentId), attachments })).digest("hex");
    const sessionKey = `${this.scope}:${input.sessionId}`;
    const partnerTurn = admission && this.partner?.authority?.(admission);
    const catalog = () => {
      const granted = (kind: "feishu" | "connectedApps") => admission &&
        (admission.kind === "schedule" || admission.kind === "owner" && !admission.toolGrants || Boolean(partnerTurn) || Boolean(admission.toolGrants?.[kind]));
      // A partner's message opens the same session an owner's message would: the whole catalog. Calls stay bound to the run's grants.
      const proposed = [
        ...(granted("feishu") && this.bot ? [feishuDefinition] : []),
        ...(granted("connectedApps") && this.appReader ? [connectedAppDefinition] : []),
        ...(admission ? this.partner?.definitions ?? [] : []),
      ];
      return proposed;
    };
    const instructionsFor = async (added: ReturnType<typeof catalog>) => {
      const snapshot = admission ? await optionalMemory(() => this.partner?.context(admission, input.input, sessionKey)) : undefined;
      const memory = snapshot && typeof snapshot === "object" && "text" in snapshot && typeof snapshot.text === "string" ? snapshot.text : "";
      const duty = this.currentInstructions?.(request.instructions, added) ?? request.instructions;
      return [duty, memory].filter(Boolean).join("\n\n");
    };
    const prepare = async (added: ReturnType<typeof catalog>, told: Record<string, unknown>) => {
      const instructions = await instructionsFor(added);
      // Admission is consumed here; native model input cannot grant itself access.
      const scheduledMemory = admission?.kind === "schedule" ? await optionalMemory(() => this.partner?.scheduledContext?.(admission)) : undefined;
      const memory = admission && await optionalMemory(() => this.partner?.liveMemory?.(admission, sessionKey));
      const last = this.store.get<{ revision?: string; refresh?: boolean }>("business_memory_delivery", sessionKey);
      if (memory && mode !== "compact" && (last?.refresh || (last?.revision ?? memory.frozen) !== memory.revision))
        told = { ...told, currentMemory: memory.text };
      let toolOutput = request.toolOutput;
      if (scheduledMemory && toolOutput) {
        let original = toolOutput.output;
        if (typeof original === "string") { try { original = JSON.parse(original); } catch { /* Plain text is also valid tool output. */ } }
        // Deliver the read-only snapshot once, in the native result when available.
        const body = original && typeof original === "object" && !Array.isArray(original) ? original : { taskOutput: original };
        toolOutput = { ...toolOutput, output: JSON.stringify({ ...body, scheduledMemory }) };
      }
      // Keep the original task details (e.g. time zone and cursor) when adding per-turn data.
      const { continues, discussion, delegation, forwarded: update, ...data } = told;
      const extra = scheduledMemory && !toolOutput ? { ...data, scheduledMemory } : data;
      const directive = typeof continues === "string" ? continues : undefined;
      const supports = (this as { supportsTurnInstructions?: boolean }).supportsTurnInstructions;
      const prefix = discussion || delegation;
      const input = typeof update === "string" ? update : prefix ? [prefix, discussion ? discussionQuestion(request.input) ?? request.input : request.input].join("\n\n") : request.input;
      // Native slash commands can skip context.
      const skipsContext = /^\/[\w-]+(?:\s|$)/.test(input);
      const rosterDigest = !skipsContext && admission?.kind !== "schedule" && typeof data.partners === "string"
        ? createHash("sha256").update(data.partners).digest("hex") : undefined;
      const context = request.context;
      const base = context == null ? {} : typeof context === "object" && !Array.isArray(context) ? context : { data: context };
      // Consume the web command before native kernels can interpret it as a slash command of their own.
      const { attachments: _attachments, files: _files, ...metadata } = request;
      const forwarded = { ...metadata, ...(admission?.expiresAt && { deadlineAt: admission.expiresAt }),
        input, instructions: directive && !supports ? [instructions, directive].filter(Boolean).join("\n\n") : instructions,
        ...(directive && supports && { turnInstructions: directive }), ...(added.length ? { tools: [...(request.tools ?? []), ...added] } : {}),
        ...(toolOutput ? { toolOutput } : {}),
        ...(Object.keys(extra).length ? { context: { ...base, ...extra } } : {}) };
      return { hash, request: forwarded, ...(typeof update === "string" && { rawInput: request.input }), sessionKey, rosterDigest, memoryRevision: skipsContext ? undefined : memory?.revision ?? scheduledMemory?.revision,
        ...(admission ? { admission } : {}) };
    };
    let selected = requestId ? this.store.get<Awaited<ReturnType<typeof prepare>>>("business_run_requests", requestId) : undefined;
    if (selected && selected.hash !== hash) throw new RouterError("business_run_request_conflict", 409);
    if (!selected) {
      // What the turn is told is read once, with its first request; a retry sends what was saved.
      const added = catalog();
      selected = await prepare(added, admission
        ? await this.partner?.turnContext?.(admission, input.sessionId, added.map(tool => tool.name)) ?? {} : {});
      if (requestId && !this.store.insert("business_run_requests", requestId, selected)) {
        selected = this.store.get<Awaited<ReturnType<typeof prepare>>>("business_run_requests", requestId)!;
        if (selected.hash !== hash) throw new RouterError("business_run_request_conflict", 409);
      }
    }
    // Even a legacy journal may supply only metadata. Authenticate the live bytes with the original hash above.
    const { attachments: _legacy, files: _streams, ...metadata } = selected.request as typeof request;
    let run: Awaited<ReturnType<HostPort["start"]>>;
    try {
      run = await this.submit({ ...metadata, ...(files && { files }), ...(attachments && { attachments }) });
    } catch (error) {
      // Match Router's definite submission rejections. Transport errors must remain recoverable by findRun.
      if (requestId && (error instanceof ChannelHttpError || error instanceof RouterError) &&
          [400, 401, 403, 404, 409, 413, 422].includes(error.status)) this.store.delete("business_run_requests", requestId);
      throw error;
    }
    this.saveGrant(run.id, selected.admission);
    // Only an owner's turn has a human's input. Delivered input is a tool output, or text for a runtime that takes no tool output.
    this.store.set("business_turn_inputs", `${this.scope}:${run.id}`, { sessionKey, requestId, rosterDigest: selected.rosterDigest, memoryRevision: selected.memoryRevision, mode, sessionId: input.sessionId,
      input: input.toolOutput ? JSON.stringify(input.toolOutput) : input.input, inputRole: delivered(selected.admission, input.toolOutput) ? "tool" : "user" });
    await this.observed(run);
    return run;
  }
  override async findRun(runtimeId: string, requestKey: string) {
    const run = await super.findRun(runtimeId, requestKey);
    if (run) {
      const requestId = `${this.scope}:${runtimeId}:${requestKey}`;
      const pending = this.store.get<{ rawInput?: string; rosterDigest?: string; memoryRevision?: string; request: { mode?: string; sessionId: string; input: string; instructions: string; toolOutput?: unknown }; sessionKey: string; admission?: RunAdmission }>(
        "business_run_requests", requestId);
      if (pending) {
        if (run.runtimeId !== runtimeId || run.sessionId !== pending.request.sessionId) throw new RouterError("business_run_scope_mismatch", 409);
        this.store.set("business_turn_inputs", `${this.scope}:${run.id}`, { rosterDigest: pending.rosterDigest, memoryRevision: pending.memoryRevision, mode: pending.request.mode, sessionKey: pending.sessionKey, requestId, sessionId: pending.request.sessionId,
          input: pending.request.toolOutput ? JSON.stringify(pending.request.toolOutput) : pending.rawInput ?? pending.request.input, inputRole: delivered(pending.admission, pending.request.toolOutput) ? "tool" : "user" });
        this.saveGrant(run.id, pending.admission);
        await this.observed(run);
      }
    }
    return run;
  }
  override async get(id: string, options?: { readOnly: true }) {
    const run = await super.get(id);
    if (!options?.readOnly) await this.observed(run);
    return run;
  }
  private async observed(run: Awaited<ReturnType<HostPort["get"]>>) {
    if (run.status !== "running" && !run.outcome?.outcomeUnknown) {
      const key = `${this.scope}:${run.id}`;
      const requestId = this.store.get<{ requestId?: string }>("business_turn_inputs", key)?.requestId;
      if (requestId?.startsWith(this.scope + ":")) this.store.delete("business_run_requests", requestId);
    }
    this.partner?.observe?.(run);
    if (run.status !== "running" && this.apps && this.principal) {
      const prefix = `${this.scope}:${run.id}:`;
      const withdraw = async (id: string) => { await this.desk(run.id)?.withdraw(id); };
      if (this.apps.approvals) await closeRunApprovals(this.store, this.apps.approvals, this.principal.agentId, run.id, withdraw, this.scope);
      for (const { id, value } of this.store.entriesByStatus<SiteRequest>("browser_site_requests", ["open"])) {
        if (!id.startsWith(prefix)) continue;
        if (transition<SiteRequest>(this.store, "browser_site_requests", id, "open", "closed") && value.desk)
          await withdraw(value.desk).catch(() => undefined);
      }
      for (const { id, value } of this.store.entriesByStatus<Handoff>("browser_handoffs", ["open"])) {
        if (!id.startsWith(prefix)) continue;
        await this.cancelHandoff(value);
        transition<Handoff>(this.store, "browser_handoffs", id, "open", "closed");
      }
    }
    if (run.status !== "running" && this.partner?.finish) {
      const grant = this.store.get<{ admission?: RunAdmission }>("business_runs", `${this.scope}:${run.id}`);
      if (grant?.admission?.kind === "owner") await this.partner.finish(grant.admission, run.status === "completed" && !run.outcome?.outcomeUnknown);
    }
    this.observeCompleted(run);
  }
  private observeCompleted(run: Awaited<ReturnType<HostPort["get"]>>) {
    if (run.status === "running") return;
    const key = `${this.scope}:${run.id}`;
    const grant = this.store.get<{ admission?: RunAdmission }>("business_runs", key);
    const turn = this.store.get<{ rosterDigest?: string; memoryRevision?: string; mode?: string; sessionKey: string; sessionId: string; input: string; inputRole?: "user" | "tool" }>("business_turn_inputs", key);
    if (!grant?.admission || !turn || this.store.get("business_turn_observed", key)) return;
    // A retry reuses the journaled snapshot. Only acknowledge a delivered turn, once.
    const { rosterDigest, memoryRevision, mode, ...observed } = turn;
    // Rediscovering a run restores its original inputs. The writer's later revision belongs to the run.
    const revision = this.store.get<string>("business_memory_writes", key) ?? memoryRevision;
    if (!this.store.get("business_memory_observed", key)) this.store.transaction(() => {
      if ((run as { compacted?: boolean }).compacted || (mode === "compact" && run.status === "completed")) {
        this.store.set("business_memory_delivery", turn.sessionKey, { refresh: true });
        this.partner?.acknowledgeRoster?.(turn.sessionId);
      } else if (run.status === "completed" && !run.outcome?.outcomeUnknown) {
        if (revision) this.store.set("business_memory_delivery", turn.sessionKey, { revision });
        if (rosterDigest) this.partner?.acknowledgeRoster?.(turn.sessionId, rosterDigest);
      }
      this.store.delete("business_memory_writes", key);
      this.store.set("business_memory_observed", key, true);
    });
    if (!this.completed) return;
    // The observer only enqueues local work; no model or remote calls on the foreground path.
    try {
      this.completed({ ...observed, outcome:run.outcome?.outcomeUnknown?"unknown":run.status, admission: grant.admission, runId: run.id, answer: run.answer,
        ...(typeof run.createdAt === "string" && { createdAt: Date.parse(run.createdAt) }),
        ...(typeof run.finishedAt === "string" && { finishedAt: Date.parse(run.finishedAt) }) });
      this.store.set("business_turn_observed", key, true);
      this.store.delete("business_observation_errors", key);
    } catch {
      // Memory bookkeeping must not turn a completed owner task into a failed run.
      this.store.set("business_observation_errors", key, { status: "failed", error: "memory_bookkeeping_failed", runId: run.id });
    }
  }
  override async nativeSessions(input: Parameters<HttpAgentHost["nativeSessions"]>[0]) {
    const result = await super.nativeSessions(input).catch((error: unknown) => {
      // Adapters can reject a missing method before issuing any native request. Preserve this
      // distinction through Router, which otherwise treats upstream 500s as an uncertain outcome.
      if (input.action === "fork" && error instanceof ChannelHttpError &&
        ["native_session_fork_unsupported", "native_fork_entry_id_required"].includes(error.code))
        throw new RouterError("native_session_fork_unsupported", 409);
      throw error;
    });
    if (input.action === "fork" && input.sessionId && input.targetSessionId) {
      this.partner?.inheritMemory?.(`${this.scope}:${input.sessionId}`, `${this.scope}:${input.targetSessionId}`);
      // A fork at an earlier entry may predate the last roster sent to the source.
      if (!input.entryId && !input.beforeEntryId) this.partner?.inheritRoster?.(input.sessionId, input.targetSessionId);
    }
    return result;
  }
  private saveGrant(runId: string, admission?: RunAdmission) {
    const key = `${this.scope}:${runId}`;
    const prior = this.store.get<{ admission?: RunAdmission; count: number }>("business_runs", key);
    if (prior && JSON.stringify(prior.admission) !== JSON.stringify(admission)) throw new Error("business_run_grant_conflict");
    if (!prior) this.store.set("business_runs", key, { ...(admission ? { admission } : {}), count: 0 });
  }
  private admission(value: unknown) {
    return this.principal ? validAdmission(value, this.principal.agentId, this.principal.owner, this.principal.validate) : undefined;
  }
  private ownsCall(call: HostCall) {
    return [feishuDefinition, connectedAppDefinition, ...(this.partner?.definitions ?? [])].some(tool => sameTool(tool, call));
  }
  override async calls(id: string, options?: { readOnly: true }): ReturnType<HostPort["calls"]> {
    // Synthetic IDs belong to Mau. A sandbox Host listing one could put its own text on Mau's approval.
    const calls = (await super.calls(id)).filter(call => ![APPROVAL_PREFIX, HANDOFF_PREFIX, SITE_PREFIX].some(prefix => call.id.startsWith(prefix)));
    const visible = calls.filter(call => call.kind !== "tool" || !this.ownsCall(call));
    // Reopening history must neither start a tool nor poll/settle a product approval.
    if (options?.readOnly) return visible;
    for (const call of calls) {
      if (!this.ownsCall(call) || call.kind !== "tool" || call.status !== "pending") continue;
      const pendingKey = `${id}:${call.id}`;
      let operation = this.pending.get(pendingKey);
      if (!operation) {
        operation = (async () => {
          const grantKey = `${this.scope}:${id}`;
          const grant = this.store.get<{ admission?: RunAdmission; count: number }>("business_runs", grantKey);
          let result: unknown, delivered: (() => void) | undefined;
          const relay = call.nativeCallId?.startsWith("relay:") === true;
          let started: { key: string; hash: string } | undefined;
          try {
            if (grant?.admission?.expiresAt && Date.parse(grant.admission.expiresAt) <= Date.now())
              throw new Error("business_tool_deadline_exceeded");
            const admission = this.admission(grant?.admission);
            if (!grant || !admission || call.runId !== id) throw new Error("business_tool_not_authorized");
            const productTool = this.partner?.definitions.some(d => sameTool(d, call));
            const kind = call.name === connectedAppDefinition.name ? "connectedApps" : "feishu";
            const assigned = kind === "connectedApps" && this.partner?.authority?.(admission);
            const read = productTool && call.name === "session_search" && resultRead.safeParse(call.input);
            if (productTool ? !(read && read.success) && !scheduledTool(admission, call.name) : !assigned && !(admission.kind === "owner" && !admission.toolGrants) && !admission.toolGrants?.[kind]) throw new Error("business_tool_not_authorized");
            if (!productTool && (kind === "connectedApps" ? !this.appReader : !this.bot)) throw new Error("business_tool_not_authorized");
            const receiptKey = `${grantKey}:${call.id}`;
            const hash = createHash("sha256").update(JSON.stringify([call.namespace ?? null, call.name, call.input])).digest("hex");
            const prior = this.store.get<{ hash: string; result?: unknown; approval?: boolean }>("business_call_receipts", receiptKey);
            if (prior) {
              if (prior.hash !== hash) throw new Error("business_call_changed");
              result = prior.approval && prior.result === undefined ? WAITING
                : prior.result ?? { isError: true, status: "uncertain", error: "business_call_outcome_unknown" };
              // Only the tool's own result counts as delivered, not the notice that its outcome is unknown.
              if (productTool && prior.result !== undefined) delivered = () => this.partner?.delivered?.(call.name, admission, call.id);
            } else {
            // A call past its deadline is not started. One that waits for the owner is ended by its approval record above.
            if (call.deadlineAt !== null && !(Date.parse(call.deadlineAt) > Date.now())) throw new Error("business_tool_deadline_exceeded");
            const scheduleKey = this.partner?.scheduleId?.(admission);
            const count = scheduleKey ? this.store.get<number>("schedule_calls", scheduleKey) ?? 0 : grant.count;
            const quiet = admission.kind === "schedule" && call.name === "proactive_work" &&
              z.object({ action: z.literal("quiet") }).strict().safeParse(call.input).success;
            // Reading the receipt of an already charged call consumes no new scheduled operation.
            const charged = !quiet && !(read && read.success);
            if (charged && admission.maxToolCalls !== undefined && count >= admission.maxToolCalls) throw new Error("business_tool_budget_exhausted");
            this.store.transaction(() => {
              if (charged && scheduleKey) this.store.set("schedule_calls", scheduleKey, count + 1);
              else if (charged && admission.maxToolCalls !== undefined) this.store.set("business_runs", grantKey, { ...grant, count: count + 1 });
              this.store.set("business_call_receipts", receiptKey, { hash, relay });
            });
            started = { key: receiptKey, hash };
            if (productTool) {
              if (read && read.success) {
                const { sessionId, textOffset } = read.data;
                const receipt = this.store.get<{ result?: unknown }>("business_call_receipts", `${grantKey}:${sessionId.slice(7)}`);
                result = receipt?.result === undefined ? { isError: true, error: "result_not_found" }
                  : resultPage(JSON.stringify(visibleResult(receipt.result, true)), textOffset);
              } else result = await this.partner!.execute(call.name, call.input, admission, call.id, id);
              if (call.name === "memory" && result && typeof result === "object" && "done" in result && result.done) {
                const turn = this.store.get<{ sessionKey: string }>("business_turn_inputs", grantKey);
                const own = turn && await optionalMemory(() => this.partner?.liveMemory?.(admission, turn.sessionKey));
                if (own) this.store.set("business_memory_writes", grantKey, own.revision);
              }
              delivered = () => this.partner?.delivered?.(call.name, admission, call.id);
            } else if (call.name === connectedAppDefinition.name) {
              const parsed = connectedAppInput.safeParse(call.input);
              if (!parsed.success) throw parsed.error;
              const tracked = admission.kind === "schedule" && parsed.data.action === "call";
              if (tracked) this.partner?.sourceCall?.(admission, receiptKey, undefined, hash);
              try { result = await this.connectedApp(parsed.data, admission, call); }
              catch (error) {
                if (tracked) this.partner?.sourceCall?.(admission, receiptKey, error);
                throw error;
              }
              if (tracked && result !== WAITING) this.partner?.sourceCall?.(admission, receiptKey, result);
            } else {
              const parsed = feishuInput.safeParse(call.input);
              if (!parsed.success) throw parsed.error;
              result = await this.bot!.read(parsed.data.args);
            }
            this.store.set("business_call_receipts", receiptKey, result === WAITING ? { hash, relay, approval: true } : { hash, relay, result });
            }
          } catch (error) {
            result = toolFailure(call.name, error);
            if (started) this.store.set("business_call_receipts", started.key, { hash: started.hash, relay, result });
          }
          // A write awaiting the owner keeps its Host call pending; the approval card resolves it.
          if (result !== WAITING) { await this.deliver(id, call.id, result, relay, call.name === "connected_apps" || call.name === "feishu_bot_read"); delivered?.(); }
        })().finally(() => this.pending.delete(pendingKey));
        this.pending.set(pendingKey, operation);
      }
      await operation;
    }
    const cards = [...await this.approvals?.synthetic(id, calls, this.desk(id)) ?? [], ...this.handoffCards(id), ...await this.siteCards(id, calls)];
    return [...visible, ...cards];
  }
  /** Synthetic IDs are answered here and never forwarded to Host. */
  override async resolve(id: string, callId: string, result: unknown) {
    if (callId.startsWith(APPROVAL_PREFIX)) {
      if (!this.approvals) throw new RouterError("approval_not_found", 404);
      return this.approvals.decide(id, callId, result);
    }
    if (callId.startsWith(HANDOFF_PREFIX)) return this.answerHandoff(id, callId.slice(HANDOFF_PREFIX.length), result);
    if (callId.startsWith(SITE_PREFIX)) return this.answerSite(id, callId.slice(SITE_PREFIX.length), result);
    return super.resolve(id, callId, result);
  }
  /** Where the owner is asked for a run that handles a partner's message: the conversation that message came from. */
  private desk(runId: string) {
    const admission = this.admission(this.store.get<{ admission?: RunAdmission }>("business_runs", `${this.scope}:${runId}`)?.admission);
    if (!admission) return undefined;
    return this.approvalDesk(admission, this.partner?.authority?.(admission));
  }
  private approvalDesk(admission: RunAdmission, partner: PartnerAuthority | undefined) {
    return this.apps?.employeeDesk?.(admission.kind === "schedule") ?? partner?.approvals;
  }
  /** Test and shutdown hook: wait for decided approvals of a run to reach Host. */
  async settled(runId: string) {
    await this.siteWork.waitFor(`${this.scope}:${runId}:`);
    await this.approvals?.waitFor(runId);
  }
  private async deliver(runId: string, callId: string, result: unknown, relay: boolean, connector: boolean, tolerateClosed = false) {
    const images = result && typeof result === "object" && Array.isArray((result as Record<string, unknown>)[IMAGE_ITEMS])
      ? (result as Record<string, unknown>)[IMAGE_ITEMS] as string[] : [];
    const body = visibleResult(result, connector, relay);
    let text = JSON.stringify(body);
    const bytes = Buffer.byteLength(text);
    if (!relay && bytes > 100_000) {
      const preview = resultPage(text, 0, 2048).text;
      let path: string | undefined;
      if ((this as { supportsTemporaryResults?: boolean }).supportsTemporaryResults) {
        try {
          const file = await this.http.request("/v1/runs/" + encodeURIComponent(runId) + "/result-file", { body: { content: text } });
          path = z.string().regex(/^\.agent-host\/results\/[a-f0-9-]+\.json$/).parse(file.path);
        } catch { /* Hosts without writable files still serve the same-run receipt. */ }
      }
      const meta = { bytes, preview, ...(body && typeof body === "object" && "isError" in body && body.isError
        ? { isError: true, outcome: "outcome" in body ? body.outcome : "unknown" } : {}) };
      text = JSON.stringify(path ? { ...meta, path, instruction: "Read or search the JSON file in your workspace during this turn." }
        : { ...meta, reference: "result:" + callId,
          instruction: "In this run use session_search with action=read, sessionId=reference and textOffset=0, then follow nextOffset." });
    }
    const value = toolEnvelope(body, text, images);
    try { await super.resolve(runId, callId, value); }
    catch (error) {
      // An approval decided after Host closed the call has nowhere to go; a transient failure retries.
      if (!tolerateClosed || (await super.calls(runId)).some(call => call.id === callId && call.status === "pending")) throw error;
    }
  }
  private async connectedApp(input: z.infer<typeof connectedAppInput>, admission: RunAdmission, call: HostCall): Promise<unknown> {
    const apps = this.apps, partnerTurn = this.partner?.authority?.(admission);
    // A verified partner assignment uses the receiving employee's connections. Explicit schedule/review grants
    // continue to limit calls to the resources named when that work was created.
    const granted = partnerTurn ? undefined : admission.toolGrants?.connectedApps;
    let connections = (apps?.connections() ?? []).filter(id => !granted || granted.connections.includes(id));
    let blocked: string[] = [];
    if (apps?.ownerPrivate && !(await apps.ownerPrivate.admitted(admission))) {
      const ids = await apps.ownerPrivate.connections(admission, connections);
      blocked = connections.filter(id => !ids || ids.has(id));
      connections = connections.filter(id => !blocked.includes(id));
    }
    const scope = blocked.length ? { connections, ...(granted?.operations ? { operations: granted.operations } : {}) } : granted;
    const browser = (apps?.browser() ?? []).filter(id => connections.includes(id));
    // Schedules can request approval only when the employee has an owner desk.
    const desk = this.approvalDesk(admission, partnerTurn);
    const mayAsk = admission.kind === "owner" || partnerTurn?.write === true || (admission.kind === "schedule" && !!desk);
    const write = !!this.approvals && mayAsk;
    const options = write ? { write: true } : undefined;
    const read = (value: z.infer<typeof connectedAppInput>) => options ? this.appReader!(value, scope, options)
      : scope ? this.appReader!(value, scope) : this.appReader!(value);
    const unavailable = blocked.map(connection => ({ connection, reason: OWNER_PRIVATE_ONLY }));
    if (input.action === "accounts") return read(input);
    if (input.action === "tools") {
      const catalog = blocked.length && !connections.length ? { status: "completed", tools: [] } : agentCatalog(await read(input), browser);
      if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return catalog;
      return { ...modelCatalog(catalog, input.name), ...(unavailable.length ? { unavailableHere: unavailable } : {}) };
    }
    const refused = blocked.find(id => input.name?.startsWith(`${id.replaceAll("-", "_")}__`));
    if (refused) return ownerPrivateRefusal(refused);
    const found = input.name ? browserTool(input.name, browser) : undefined;
    // Site access follows the same owner approval boundary, even for a read-only browser command.
    const session = found && mayAsk && apps?.sites
      ? this.store.get<{ sessionKey: string }>("business_turn_inputs", `${this.scope}:${call.runId}`)?.sessionKey : undefined;
    const task = session === undefined ? undefined : createHash("sha256").update(session).digest("hex");
    const commands = found?.tool === "agent_browser_read" || found?.tool === "agent_browser_write";
    let args = input.arguments ?? {};
    if (found) {
      // An upload names the current site for the owner's approval; it is read from the browser, not from the model.
      const currentUrl = async () => {
        const page = await read({ action: "call", name: browserToolName(found.connection, "agent_browser_read"), arguments: { args: ["get", "url"], ...(task ? { task } : {}) } });
        const output = z.object({ status: z.literal("completed"), result: z.object({ output: z.string() }) }).safeParse(page);
        return output.success ? output.data.result.output.trim() : undefined;
      };
      try { args = await prepareBrowser(found.tool, args, apps?.files, currentUrl); }
      catch (error) { if (error instanceof RelayError) return { status: "failed", error: error.message }; throw error; }
      if (commands && task) args = { ...args, task };
    }
    const outcome = await read({ ...input, arguments: args });
    const site = found?.tool === "agent_browser_read" ? siteRequired.safeParse(outcome) : undefined;
    if (site?.success) {
      if (!task) return siteUnavailableHere(site.data.detail.site);
      // The record comes first: a card without one would be a question nobody reads the answer to.
      const id = `${this.scope}:${call.runId}:${call.id}`;
      const deskId = desk?.choice ? "site-" + createHash("sha256").update(id).digest("hex").slice(0, 40) : undefined;
      this.store.insert("browser_site_requests", id, { ...(deskId ? { desk: deskId } : {}), status: "open", runId: call.runId, callId: call.id, deadlineAt: call.deadlineAt,
        owner: admission.owner, agentId: admission.agentId, connections, connection: found!.connection, site: site.data.detail.site, command: site.data.detail.command, task,
        name: input.name!, arguments: args, ...(scope ? { scope } : {}), write } satisfies SiteRequest);
      if (deskId && desk) {
        try {
          await desk.open({ id: deskId, deadlineAt: call.deadlineAt, summary: siteCardInput(site.data.detail.site, site.data.detail.command).questions[0]!.question,
            choices: Object.entries(SITE_CHOICES).map(([id, label]) => ({ id, label })) });
        } catch { this.store.delete("browser_site_requests", id); return siteUnavailableHere(site.data.detail.site); }
      }
      return WAITING;
    }
    return this.appResult(call, input.name ?? "", outcome, { owner: admission.owner, agentId: admission.agentId, connections }, write, desk);
  }
  /** What a connected-app call comes to: a refusal where the owner cannot be asked, a wait for their approval, or its result. */
  private async appResult(call: Pick<HostCall, "runId" | "id" | "deadlineAt">, name: string, outcome: unknown, principal: { owner: string; agentId: string; connections: string[] },
    write: boolean, desk?: ApprovalDesk) {
    // The owner set this operation to ask, and this turn has no way to ask.
    const refusal = z.object({ status: z.literal("failed"), error: z.literal("connector_operation_requires_approval") }).passthrough().safeParse(outcome);
    if (refusal.success) return approvalUnavailableHere(refusal.data);
    const approval = approvalRequired.safeParse(outcome);
    if (approval.success) {
      if (!write || !this.approvals) return { status: "failed", error: "owner_approval_unavailable" };
      const requested = await this.approvals.request(call as HostCall, name, principal, approval.data, desk);
      return "result" in requested ? requested.result : WAITING;
    }
    return this.finishApp(call, name, outcome);
  }
  /**
   * Site cards of this run. A card is withdrawn when its call is gone or past its deadline. After a restart an answer
   * not yet acted on is taken up again, and a command that may already have run is reported as such, not repeated.
   */
  private async siteCards(runId: string, hostCalls: HostCall[]): Promise<HostCall[]> {
    const prefix = `${this.scope}:${runId}:`, cards: HostCall[] = [];
    for (const { id, value } of this.store.entriesByStatus<SiteRequest>("browser_site_requests", ["open", "decided", "running"])) {
      if (!id.startsWith(prefix)) continue;
      if (value.status !== "open") { void this.settleSite(id).catch(() => undefined); continue; }
      if (!callPending(value, hostCalls)) {
        if (value.desk) await this.desk(runId)?.withdraw(value.desk).catch(() => undefined);
        transition<SiteRequest>(this.store, "browser_site_requests", id, "open", "closed");
        continue;
      }
      if (value.desk) {
        const choice = await this.desk(runId)?.choice?.(value.desk).catch(() => undefined);
        if ((choice === "task" || choice === "always" || choice === "deny") && this.decideSite(id, choice)) await this.settleSite(id);
        continue;
      }
      cards.push({ id: SITE_PREFIX + value.callId, runId, kind: "interaction", name: handoffMethod, status: "pending", deadlineAt: value.deadlineAt,
        input: siteCardInput(value.site, value.command) });
    }
    return cards;
  }
  private decideSite(id: string, choice: NonNullable<SiteRequest["choice"]>) {
    return transition<SiteRequest>(this.store, "browser_site_requests", id, "open", "decided", { choice });
  }
  private async answerSite(runId: string, callId: string, result: unknown) {
    const id = `${this.scope}:${runId}:${callId}`, record = this.store.get<SiteRequest>("browser_site_requests", id);
    if (!record || record.desk || record.status !== "open") return;
    const answer = siteAnswer(result);
    const choice = answer === SITE_CHOICES.task ? "task" : answer === SITE_CHOICES.always ? "always" : answer === SITE_CHOICES.deny ? "deny" : undefined;
    if (!choice) throw new RouterError("invalid_site_choice", 400);
    if (callPending(record, await super.calls(runId)) && this.decideSite(id, choice))
      void this.settleSite(id).catch(() => undefined);
  }
  private settleSite(id: string, reason?: string): Promise<void> {
    return this.siteWork.run(id, () => this.settleSiteOnce(id, reason));
  }
  private async settleSiteOnce(id: string, reason?: string) {
    const record = this.store.transaction(() => {
      const current = this.store.get<SiteRequest>("browser_site_requests", id);
      if (current?.status === "decided") this.store.set("browser_site_requests", id, { ...current, status: "running" });
      return current;
    });
    if (record?.status !== "decided" && record?.status !== "running") return;
    let value: unknown;
    try {
      if (record.status === "running") value = { isError: true, status: "uncertain", error: "business_call_outcome_unknown" };
      else if (record.choice === "deny" || !this.apps?.sites || !this.appReader) value = siteDenied(record.site, reason);
      else {
        await this.apps.sites.allowSite(record.owner, record.connection, record.site, record.choice === "task" ? record.task : undefined);
        const outcome = await this.appReader({ action: "call", name: record.name, arguments: record.arguments }, record.scope, record.write ? { write: true } : undefined);
        // The permission was recorded, so a second refusal for the site is not asked about again.
        value = siteRequired.safeParse(outcome).success ? siteDenied(record.site, "permission_not_recorded")
          : await this.appResult({ runId: record.runId, id: record.callId, deadlineAt: record.deadlineAt }, record.name, outcome, record, record.write, this.desk(record.runId));
      }
    } catch { value = { status: "failed", error: "connected_app_unavailable" }; }
    // The operation itself is set to ask: its approval card answers the call from here on.
    if (value !== WAITING) await this.resolveAppCall(record, value);
    this.store.set("browser_site_requests", id, { ...record, status: "closed" });
  }
  private async finishApp(call: Pick<HostCall, "runId" | "id">, name: string, outcome: unknown) {
    if (/^mail_[a-f0-9]+__download_attachment$/.test(name)) {
      const transfer = z.object({ status:z.literal("completed"), result:z.object({
        fileId:z.uuid(), name:z.string(), mediaType:z.string(), size:z.number().int().min(0).max(128*1024*1024),
      }) }).safeParse(outcome);
      if (!transfer.success) return scrub(outcome);
      const port = this.apps?.approvals, principal = this.principal;
      if (!principal || !port?.claimFile || !this.apps?.files) return { status:"failed", error:"mail_workspace_unavailable" };
      const { fileId, name:fileName, mediaType, size } = transfer.data.result;
      try {
        const bytes = await port.claimFile(principal.owner,principal.agentId,fileId,size);
        const result = await saveWorkspaceFile(await this.apps.files(), { name:fileName, mediaType },bytes,"mail_downloads");
        return { status:"completed", result };
      } catch { return { status:"failed", error:"mail_download_failed" }; }
    }
    const found = browserTool(name, this.apps?.browser() ?? []);
    if (!found) return scrub(outcome);
    try {
      return await finishBrowser(found.tool, outcome, this.apps?.files, handoff => {
        const key = `${this.scope}:${call.runId}:${call.id}`;
        if (found.tool === "handoff_status") {
          for (const {id, value} of this.store.entriesByStatus<Handoff>("browser_handoffs", ["open"])) {
            if (id.startsWith(`${this.scope}:${call.runId}:`) && value.handoffId === handoff.handoffId && value.connection === found.connection)
              transition<Handoff>(this.store, "browser_handoffs", id, "open", "closed");
          }
        }
        this.store.insert("browser_handoffs", key, { ...handoff, connection: found.connection, runId: call.runId, callId: call.id, status: "open" } satisfies Handoff);
      });
    } catch (error) {
      if (error instanceof RelayError) return { status: "failed", error: error.message };
      throw error;
    }
  }
  private handoffCards(runId: string): HostCall[] {
    const prefix = `${this.scope}:${runId}:`, cards: HostCall[] = [];
    for (const { id, value } of this.store.entriesByStatus<Handoff>("browser_handoffs", ["open"])) {
      if (!id.startsWith(prefix)) continue;
      if (value.expiresAt && Date.parse(value.expiresAt) <= Date.now()) { transition<Handoff>(this.store, "browser_handoffs", id, "open", "closed"); continue; }
      cards.push({ id: HANDOFF_PREFIX + value.callId, runId, kind: "interaction", name: handoffMethod, status: "pending", deadlineAt: value.expiresAt,
        input: handoffCardInput(value, handoffCancel) });
    }
    return cards;
  }
  private async answerHandoff(runId: string, callId: string, result: unknown) {
    const key = `${this.scope}:${runId}:${callId}`;
    const handoff = this.store.get<Handoff>("browser_handoffs", key);
    if (!handoff || handoff.status !== "open" || handoff.expiresAt && Date.parse(handoff.expiresAt) <= Date.now()) return;
    const answer = z.object({ answers: z.object({ handoff: z.object({ answers: z.array(z.string()).min(1) }) }) }).safeParse(result).data?.answers.handoff.answers[0];
    if (answer !== handoffCancel) {
      // Router routes the owner's next chat line to an open card; hand that text to the Agent instead of dropping it.
      if (answer) await super.steer(runId, answer).catch(() => undefined);
      return;
    }
    await this.cancelHandoff(handoff);
    transition<Handoff>(this.store, "browser_handoffs", key, "open", "closed");
  }
  /** The owner's click on the trusted card is the decision; a connector approval for this exact cancel is granted. */
  private async cancelHandoff(handoff: Handoff) {
    const grant = this.store.get<{ admission?: RunAdmission }>("business_runs", `${this.scope}:${handoff.runId}`);
    const admission = this.admission(grant?.admission);
    if (!admission || admission.kind !== "owner" || !this.appReader) return;
    const name = browserToolName(handoff.connection, "handoff_cancel"), port = this.apps?.approvals;
    const outcome = await this.appReader({ action: "call", name, arguments: { handoffId: handoff.handoffId } },
      { connections: [handoff.connection] }, port ? { write: true } : undefined);
    const approval = approvalRequired.safeParse(outcome);
    if (!approval.success || !port) return;
    const view = await port.operation(approval.data.operationId);
    if (view?.status === "pending" && view.owner === admission.owner && view.agentId === admission.agentId && view.connectionId === handoff.connection &&
      view.tool === "handoff_cancel" && JSON.stringify(view.input) === JSON.stringify({ handoffId: handoff.handoffId }))
      await port.approve(admission.owner, view.id, view.digest);
  }
}
