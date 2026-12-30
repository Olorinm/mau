import { confirmation, ownerDesk } from "./owner-questions.js";
import express from "express";
import { kernelProfile } from "./host-permission-profiles.js";
import { rateLimit } from "express-rate-limit";
import { readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { workspaceFile, workspaceRuntime } from "./workspace-files.js";
import { z } from "zod";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { attachSsh, sshKeyId } from "./ssh.js";
import { webConsole } from "./web.js";
import { createRouter, HttpAgentHost, RouterError, type ServiceConfig, type ServiceDependencies } from "@agent-router/server";
import { EnvironmentManager, environmentOptionsSchema, type Environments } from "./environments.js";
import { AccessTokens } from "./access-tokens.js";
import { apiInput, apiReference, apiRoot, requestScope } from "./api-reference.js";
import { BusinessTools, feishuBotReadersSchema } from "./business-tools.js";
import { DurableStore } from "./store.js";
import { ConnectorAccounts, connectInputSchema, connectorAccountsSchema, policySettingsSchema, siteAccessInputSchema } from "./connector-accounts.js";
import { MiniApps } from "./mini-apps.js";
import { listApps, type AppDirectory } from "./apps.js";
import { ConnectorRuntime } from "./connector-runtime.js";
import { ConnectedApps, connectedAppsSchema, connectorAssignmentInput } from "./connected-apps.js";
import { AgentSkills } from "./agent-skills.js";
import { PartnerContext, MemoryError } from "./partner-context.js";
import { telemetryCounts } from "./scheduled-telemetry.js";
import { routerAdmission } from "./run-admission.js";
import { OWNER_STARTED } from "./partner-sessions.js";
import { ProactiveWork, type ProactiveRule, confirmationCard, confirmationEvent, type ProactivePort } from "./proactive.js";
import { NativePartnerTools } from "./native-work.js";
import { Partners, PartnerError, environmentPresence } from "./partners.js";
import { homedir } from "node:os";
import type { EmbeddedConnectors } from "./local-connectors.js";
import { localOwner } from "./local-login.js";
import { enrich } from "./usage-metadata.js";
import { InvalidUsageRange, UsageStore, type Measurement } from "./usage.js";
import { Prices } from "./pricing.js";
import { emptyMeasurement, runContextTokens } from "./context-size.js";
import { ExternalPartners } from "./external-partners.js";
import { closeRunApprovals } from "./connector-approvals.js";
import { SessionHistory, historyQuery } from "./session-history.js";
import { checkConnector } from "./connector-precheck.js";
import { watchLinkedTurns } from "./linked-turns.js";
import { CompletedTurns } from "./completed-turns.js";
import { NativeRelay } from "./native-relay.js";
import { StarterTeams } from "./starter-teams.js";
import { permissionSemantics } from "./host-permission-profiles.js";
import { patchPreferences, preferences, recruitmentMode, preferenceView } from "./preferences.js";
import { installedKernels, probeLogin } from "./cli/preflight.js";
import { ModelSettings } from "./model-settings.js";
import { privateConnections, ownerPrivateAdmission } from "./owner-private.js";
import { chatChannelApplication } from "./feishu-entry.js";
import { cleanRequests } from "./request-cleanup.js";
import { forwardUpdate } from "./partner-text.js";
import { readGuards } from "./outbound-guards.js";
import type { SelfUpdate } from "./cli/self-update.js";
import { LocalRestart, type RestartService } from "./local-restart.js";

export type { AppDirectory, AppSummary } from "./apps.js";

const optionsSchema = z.object({
  environments: environmentOptionsSchema,
  feishuBotReaders: feishuBotReadersSchema,
  connectorAccounts: connectorAccountsSchema,
  connectedApps: connectedAppsSchema,
  nativeWork: z.object({ partnerTools: z.boolean().default(false),
    memory: z.object({ writeApproval: z.boolean().default(false) }).strict().default({ writeApproval: false }),
  }).strict().prefault({}),
  connectionsFile: z.string().min(1).optional(),
  /** Router's edge identity (agent-router ADR 0005 18.2), validated by Router. Same shape as AGENT_EDGE_IDENTITY_FILE's `edgeIdentity`.
   * Required here or in the Router service config: it is the only owner login. */
  edgeIdentity: z.record(z.string(), z.unknown()).optional(),
}).strict();
/** The authenticated owner, as returned by Router's `authenticateRequest` (agent-router ADR 0005 18.2). */
interface OwnerPrincipal { ownerId: string; personId?: string; via?: string; email?: string; expiresAt?: number; operator?: true; granted?: true }
type EdgeIdentityConfig = NonNullable<ServiceConfig["edgeIdentity"]>;
interface OwnerRequest { headers: IncomingMessage["headers"]; method?: string | undefined; url?: string | undefined; originalUrl?: string | undefined }

/** One product process composes independent components; it shares Router accounts, never duplicates them. */
/** Product records keyed or tagged by a deleted partner: its own documents (connector assignment), business scopes
 * (`agentId:operation`), JSON keys starting with [owner, agentId], and values naming the Agent. Hashed index rows are unreachable once the ID is gone. */
async function forgetPartnerRecords(store: DurableStore, owner: string, agentId: string) {
  const prefix = JSON.stringify([owner, agentId]).slice(0, -1);
  // Keep the original value-tagged fallback for arbitrary keys. Skip JSON parsing for other agents'
  // scoped request journals and inputs, and yield between bounded rowid ranges.
  const last = Number(store.db.prepare("SELECT max(rowid) last FROM documents").get()?.last ?? 0);
  const page = store.db.prepare("SELECT rowid FROM documents WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 32");
  const remove = store.db.prepare(`DELETE FROM documents WHERE rowid>? AND rowid<=? AND
    (id=? OR (id>=? AND id<?) OR substr(id,1,length(?))=? OR
     CASE WHEN collection NOT IN ('business_turn_inputs','business_run_requests')
       THEN json_extract(value,'$.agentId')=? OR json_extract(value,'$.admission.agentId')=? ELSE 0 END)`);
  let after = 0;
  while (after < last) {
    const end = page.all(after, last).at(-1)?.rowid;
    if (!end) break;
    remove.run(after, end, agentId, agentId + ":", agentId + ";", prefix, prefix, agentId, agentId);
    after = Number(end);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

/** One start-failure line for operators: the error's name, message and first stack frame, never its properties. */
export function startFailure(error: unknown) {
  if (!(error instanceof Error)) return `mau_start_failed: ${String(error)}`;
  const frame = error.stack?.split("\n").map(line => line.trim()).find(line => line.startsWith("at "));
  return `mau_start_failed: ${error.message} (${error.name}${frame ? ", " + frame : ""})`;
}
export function createMau(config: ServiceConfig, optionsFile: string, dependencies: {
  backgroundIntervals?: { partnersMs?: number; completedMs?: number; nativeMs?: number };
  router?: Omit<ServiceDependencies, "configure" | "authorizeOperator">;
  environments?: () => Promise<Environments>;
  /** The owner's apps, from the deployment's app service. Without it the console is told there is none. */
  apps?: AppDirectory;
} = {}, serving: { connectorError?: string; embedded?: EmbeddedConnectors; updates?: SelfUpdate; webRoot?: string; restart?: RestartService; desktopProof?(challenge: unknown): { instance: string; proof: string } | undefined } = {}) {
  const base = dirname(resolve(optionsFile));
  const options = optionsSchema.parse(JSON.parse(readFileSync(optionsFile, "utf8")));
  const { embedded } = serving;
  if (embedded) {
    if (config.edgeIdentity || options.edgeIdentity || !dependencies.router?.authenticate) throw new Error("local_login_required");
    options.connectorAccounts = embedded.accounts;
    options.connectedApps = embedded.apps;
  }
  let environments: EnvironmentManager;
  const businessStore = new DurableStore(join(config.stateDir, "business-tools.sqlite"), config.serverName);
  const cleanup = new AbortController();
  let cleaning: Promise<void> | undefined;
  const guards = readGuards(base, businessStore);
  // Owner writes need an approval presenter: only Mau's authority key (connectorAccounts) can sign grants.
  const connectedApps = new ConnectedApps(options.connectedApps, base, businessStore, !!options.connectorAccounts,
    { sharedFrom: agentId => environments.sharedFrom(agentId), sharedBy: agentId => environments.sharedBy(agentId) });
  const business = new BusinessTools(options.feishuBotReaders, base, businessStore, connectedApps);
  const connectorAccounts = new ConnectorAccounts(options.connectorAccounts, base);
  embedded?.clearSigningFiles();
  if (connectorAccounts.configured) connectedApps.accountEmails = async owner => {
    const accounts = await connectorAccounts.list(owner);
    return new Map(accounts.data.flatMap(a => a.account?.email ? [[a.id, a.account.email] as const] : []));
  };
  if (connectorAccounts.configured) { business.setApprovals(connectorAccounts); business.setSites(connectorAccounts); }
  const connectorRuntime = options.connectorAccounts?.runtimeConfigFile ? new ConnectorRuntime(
    resolve(base, options.connectorAccounts.runtimeConfigFile), options.connectorAccounts.url, new URL(config.publicUrl).origin, businessStore) : undefined;
  const edgeIdentity = options.edgeIdentity as EdgeIdentityConfig | undefined ?? config.edgeIdentity;
  if (options.edgeIdentity && config.edgeIdentity) throw new Error("edge_identity_configured_twice");
  // Owners sign in through the edge identity. Only a process that supplies its own owner login starts without one:
  // local mode (`src/local-login.ts`). The console's chat source is Router's ledger, which Router always serves.
  if (!edgeIdentity && !dependencies.router?.authenticate) throw new Error("edge_identity_required");
  const tokens = new AccessTokens(businessStore);
  const usage = new UsageStore(join(config.stateDir, "usage.sqlite"),
    options.environments.execution === "native" && !edgeIdentity ? homedir() : undefined,new Prices(config.stateDir));
  const routerConfig: ServiceConfig = { ...config, stateDir: join(config.stateDir, "router"), ...(edgeIdentity ? { edgeIdentity } : {}) };
  const router = createRouter(routerConfig, {
    dependencies: {
      ...dependencies.router,
      onRuntimeChange(event) {
        if (event.reason === "binding") completedTurns.binding(event.agentId);
        else if (event.reason === "terminal") completedTurns.wake();
        if (event.reason === "binding" || event.reason === "terminal" || event.reason === "native") nativeRelay.wake(event.agentId);
        if (event.reason === "terminal") void nativeRelay.tick().then(() => environments.checkNativeUpdate(event.agentId)).catch(() => {});
        if (event.reason !== "native") partners.wake();
        dependencies.router?.onRuntimeChange?.(event);
      },
      ...(guards.enabled ? { outboundGuard: guards.factory } : {}),
      linkFilePolicy: guards.linkFilePolicy,
      // A service token without owner access does more than its default only with an access token of its owner
      // (`Mau-Token`) whose scopes cover the request. Router asks before its CSRF guard, which still applies.
      authorizeOperator: (principal, request) => tokens.authorize(principal, request),
      // Deleting a partner: stop its schedules and destroy its environments while Router still has the Agent,
      // then remove Mau's per-partner state after Router has deactivated it. A partner in a shared environment
      // leaves that environment untouched.
      beforeChatPurge:(owner,agent,session,through,native)=>history.purge(owner,agent,session,through,native),
      beforeDelete: async agent => {
        proactive.suspendAgent(agent.id);
        await environments.removeAgent(agent.owner, agent.id);
        await dependencies.router?.beforeDelete?.(agent);
      },
      afterDelete: async agent => {
        environments.forgetAgent(agent.id);
        facts.forget(agent.owner, agent.id);
        partners.forget(agent.owner, agent.id);
        history.forget(agent.owner, agent.id);
        proactive.forgetAgent(agent.id);
        await miniApps.forgetAgent(agent.owner, agent.id);
        await forgetPartnerRecords(businessStore, agent.owner, agent.id);
        modelSettings.forget(agent.id);
        await dependencies.router?.afterDelete?.(agent);
      },
    },
    connections: options.connectionsFile ? resolve(base, options.connectionsFile) : {},
    hosts: {
      assertReady: (id, binding) => environments.assertReady(id, binding),
      wake: (id, binding) => environments.wake(id, binding),
      host: (id, binding) => business.host(id, router.service.agent(id).owner, binding, environments.http(id, binding),
        (base, catalog) => environments.turnInstructions(id, base, options.nativeWork.partnerTools &&
          catalog.some(tool => tool.name === "partners")), () => environments.permissionMode(id)),
      http: (id, binding) => environments.http(id, binding),
    },
  });
  const hostOf = (owner: string, agentId: string) => router.connections.configuration(router.service.owned(agentId, owner))?.host;
  const externals = new ExternalPartners(businessStore, router.hostLinks, {
    serviceUrl: new URL(config.publicUrl).origin,
    binding: hostOf,
    watchSessions: async (owner, agentId) => watchLinkedTurns(await sessions(owner, agentId), completedTurns, businessStore),
    bind: async (owner, agentId, host) => {
      // A computer's sessions are its own: pairing one, or ending a pairing, starts the partner's execution sessions afresh.
      if (host) await router.connections.replaceHost(owner, agentId, { ...host, instanceName: "channel-host", instructions: "" });
      else await router.connections.edit(owner, agentId, config => { delete config.host; }, undefined, true);
    },
  });
  /** Every owner route and the SSH upgrade: the Access JWT when the request carries one, otherwise the bearer token. */
  // The method lets Router apply its CSRF guard (Origin, content type) to unsafe edge requests. Method, path and
  // headers let it hold a service token to an operator's requests: here that is reading, without the SSH upgrade.
  const authenticateRequest = (req: OwnerRequest): Promise<OwnerPrincipal> => {
    const request: OwnerRequest = { headers: req.headers, method: req.method, originalUrl: req.originalUrl ?? req.url };
    return router.service.authenticateRequest(request);
  };
  environments = new EnvironmentManager(router.connections, router.service, options.environments,
    base, join(config.stateDir, "mau"), dependencies.environments);
  // Refused before anything of the partner is stopped or paused: other partners still run in its environment.
  router.service.guardDelete(agentId => environments.assertUnshared(agentId));
  business.setSandboxFiles((agentId, binding) => environments.files(agentId, binding));
  // Rule: owner-identity connections (Feishu personal authorization) only in the owner's private conversation.
  business.setOwnerPrivate({ connections: (admission, assigned) => privateConnections(assigned, () =>
    connectorAccounts.configured ? connectorAccounts.usage() : connectedApps.directory(admission.agentId, admission.owner)),
    admitted: async admission => ownerPrivateAdmission(admission, await router.service.runtime(admission.agentId).then(r => r.extension, () => undefined)) });
  const skills = new AgentSkills(connectedApps, connectorRuntime ? owner => connectorRuntime.connections(owner) : undefined,
    connectorAccounts.configured ? async owner => (await connectorAccounts.list(owner)).data : undefined);
  business.setSkills(async (agentId, owner, binding) => {
    const installation = environments.skillInstallation(agentId, binding);
    if (!installation || (!options.connectedApps && !installation.bundled)) return;
    return skills.install(environments.sharedFrom(agentId) ?? agentId, owner, binding,
      () => environments.files(agentId, binding), installation.revision);
  });
  const sessions = async (owner: string, agentId: string) => {
    router.service.owned(agentId, owner);
    const value = (await router.service.runtime(agentId)).extension?.sessions;
    if (!value) throw new RouterError("host_sessions_unavailable", 409);
    return value;
  };
  business.setEmployeeDesk((agentId, owner, scheduled) => {
    const lead = environments.sharedFrom(agentId);
    if (!lead && !scheduled) return undefined;
    const destination = lead ?? agentId;
    return ownerDesk(() => sessions(owner, destination), card => ({
      title: `伙伴「${router.service.owned(agentId, owner).name}」请求批准`,
      text: [card.summary, ...(card.connection ? [`连接：${card.connection}`, JSON.stringify(card.arguments)] : [])].join("\n"),
    }));
  });
  const assertOwned = (owner: string, agentId: string) => { router.service.owned(agentId, owner); };
  const appsStore = new DurableStore(join(config.stateDir, "apps.sqlite"), config.serverName);
  const miniApps = new MiniApps(appsStore, connectedApps, connectorAccounts,
    (owner, agentId) => ownerDesk(() => sessions(owner, environments.sharedFrom(agentId) ?? agentId), card => ({
      title: "应用请求批准", text: [card.summary, card.connection, JSON.stringify(card.arguments)].join("\n"),
    })), assertOwned);
  const modelSettings = new ModelSettings(businessStore, sessions, (agentId, kernel) => environments.modelMenu(agentId, kernel));
  /** What a kernel of the environment an Agent runs in offers, whether or not a partner runs on it yet. */
  const kernelModels = (agentId: string, kernel: string) =>
    modelSettings.kernelView(environments.sharedFrom(agentId) ?? agentId, kernel, () => environments.discover(agentId, kernel));
  const facts = new PartnerContext(businessStore, assertOwned, { directory: join(config.stateDir, "mau", "memories"), writeApproval: options.nativeWork.memory.writeApproval });
  const history = new SessionHistory(businessStore, assertOwned);
  const proactiveStore = new DurableStore(join(config.stateDir, "proactive.sqlite"), config.serverName);
  const delivery = (value: { state: string; externalId?: string | null | undefined; error?: string | null | undefined } | null) => value ? {
    status: value.state === "accepted" ? "sent" : value.state,
    ...(value.externalId ? { externalId: value.externalId } : {}),
    ...(value.error ? { error: value.error } : {}),
  } : null;
  function ownerThread(owner: string, agentId: string, id: string): boolean {
    const thread = partners.sessions.get(id);
    return thread?.owner === owner && thread.agentId === agentId &&
      (!thread.startedBy.agentId || thread.startedBy.agentId === agentId);
  }
  function scheduleMessage(rule: ProactiveRule, target: string, key: string, text: string, display: Record<string, unknown>) {
    const { ledger, sessionKey } = router.service.hubs.hub(rule.owner).resolve("dm:" + rule.agentId);
    if (target !== sessionKey && !ownerThread(rule.owner, rule.agentId, target)) throw new RouterError("invalid_schedule_target", 403);
    ledger.atomic(() => {
      if (target !== sessionKey) ledger.ensureSession(target, "work", "work:" + target);
      ledger.append(target, { kind: "message", role: "assistant", senderType: "agent", senderId: rule.agentId,
        idempotencyKey: "schedule:" + key, body: { text, final: true, origin: "schedule", display } });
    });
  }
  const proactivePort: ProactivePort = {
    collaboration: id => partners.collaboration(id),
    created: rule => scheduleMessage(rule, rule.targetSessionId, rule.id, rule.name, { scheduleRule: rule.id }),
    validate: async rule => {
      if (externals.has(rule.agentId)) throw new RouterError("not_available_for_external_partner", 409);
      const work = await sessions(rule.owner, rule.agentId);
      if (ownerThread(rule.owner, rule.agentId, rule.targetSessionId)) {
        if (rule.notify.channel !== "web") throw new RouterError("thread_requires_web", 400);
      } else if (rule.notify.channel === "web") {
        // The owner's first action can be creating a schedule. Web delivery writes only to the
        // owner's ledger, even before a first message exists to establish a channel reply route.
        if (rule.targetSessionId !== work.openOwnerConversation().sessionId) throw new RouterError("invalid_schedule_target", 403);
      } else work.validateTarget(rule.targetSessionId);
      if (rule.session.type === "conversation" && !ownerThread(rule.owner, rule.agentId, rule.session.sessionId)) work.validateTarget(rule.session.sessionId);
      if (!work.deliveryConnections().includes(rule.notify.channel)) throw new RouterError("proactive_notify_channel_not_found", 400);
      const assigned = connectedApps.connections(rule.agentId, rule.owner);
      if (rule.connections.some(id => !assigned.includes(id))) throw new RouterError("proactive_connection_not_assigned", 403);
      if (rule.execution.type === "agent" && rule.skills.length) {
        const catalog = z.object({ data: z.array(z.object({ skills: z.array(z.object({ name: z.string(), path: z.string(), enabled: z.boolean().optional() })) })) }).parse(await work.skills(true));
        if (rule.skills.some(skill => !catalog.data.some(entry => entry.skills.some(found => found.name === skill.name && found.path === skill.path && found.enabled !== false))))
          throw new RouterError("proactive_skill_not_available", 403);
      }
    },
    authorized: async rule => {
      router.service.owned(rule.agentId, rule.owner);
      if (!rule.connections.length) return true;
      const assigned = connectedApps.connections(rule.agentId, rule.owner), accounts = await connectorAccounts.list(rule.owner);
      return rule.connections.every(id => assigned.includes(id) && accounts.data.some(a => a.id === id && a.state === "connected"));
    },
    check: (rule, input) => checkConnector(connectedApps, rule, input),
    sessionState: async (rule, sessionId) => {
      const runs = (await sessions(rule.owner, rule.agentId)).getSession(sessionId).runs;
      if (runs.some(run => run.phase === "unknown")) return "unknown";
      return runs.some(run => run.phase !== "finished") ? "busy" : "idle";
    },
    submit: async (rule, input) => {
      if (input.idleOnly && await proactivePort.sessionState!(rule, input.sessionId) !== "idle") throw new RouterError("scheduled_session_busy", 409);
      if (rule.allowSessionSearch && options.environments.execution === "native" && !edgeIdentity && rule.owner === localOwner(config.serverName))
        input.context.mauTelemetry = await telemetryCounts(dirname(config.stateDir)).catch(() => []);
      return (await sessions(rule.owner, rule.agentId)).submit({ ...input, admission: routerAdmission(input.admission) });
    },
    lookup: async (rule, id) => (await sessions(rule.owner, rule.agentId)).lookup(id),
    deliver: async (rule, input) => {
      const { collaboration, ...notice } = input;
      if (rule.notify?.channel === "web") {
        const target = rule.session.type === "fresh" ? "ps-" + input.eventId.slice(0, 32) : input.targetSessionId;
        if (rule.session.type === "fresh" && !partners.sessions.get(target))
          partners.sessions.open({ id: target, owner: rule.owner, agentId: rule.agentId, title: rule.name, startedBy: { ...OWNER_STARTED } });
        scheduleMessage(rule, target, input.eventId, input.text, { scheduleReport: rule.id, ...(collaboration && { collaboration }) });
        return { status: "web" };
      }
      return delivery((await sessions(rule.owner, rule.agentId)).deliver(notice))!;
    },
    delivery: async (rule, id) => delivery((await sessions(rule.owner, rule.agentId)).lookupDelivery(id)),
    cancel: async (rule, id) => { await (await sessions(rule.owner, rule.agentId)).cancel(id); },
    // The card is a request in the owner's conversation with the Agent: it belongs to no run and only the owner answers it.
    confirmations: {
      ask: async proposal => { (await sessions(proposal.owner, proposal.agentId)).request({ eventId: confirmationEvent(proposal), kind: "approval",
        ...confirmationCard(proposal), expiresAt: proposal.expiresAt }); },
      answer: async proposal => confirmation(await sessions(proposal.owner, proposal.agentId), confirmationEvent(proposal)),
      withdraw: async proposal => { (await sessions(proposal.owner, proposal.agentId)).withdrawRequest(confirmationEvent(proposal)); },
    },
  };
  const proactive = new ProactiveWork(proactiveStore, proactivePort);
  /** How full a session's context was after a run, read from the run's events at the partner's Host without waking it. */
  const contextAfter = async (agentId: string, runId: string, title:(text:string)=>void, collect: (data: Measurement) => void) => {
    const external = router.hostLinks.get(agentId);
    if (external && externals.supportsSessions(agentId)) {
      const binding = hostOf(router.service.agent(agentId).owner, agentId)?.binding;
      if (!binding || !external.online) return undefined;
      return runContextTokens(new HttpAgentHost(router.hostLinks.http(agentId, binding)), runId,title,collect);
    }
    const binding = environments.readyBindings().find(item => item.agentId === agentId);
    return binding ? runContextTokens(new HttpAgentHost(environments.http(agentId, binding.operationId, false, { activity: false })), runId,title,collect) : undefined;
  };
  const completedTurns = new CompletedTurns(businessStore, history, sessions,
    async (owner, agentId, sessionId, runId, timing) => {
      const base={owner,agentId,sessionId,runId,...timing,kernel:kernel(agentId)??"unknown"};
      usage.record({...base,...emptyMeasurement(),state:"pending"});
      let data:Measurement|undefined;
      try{
        const size=await contextAfter(agentId,runId,text=>{ if(!history.erased(owner,agentId,sessionId)) partners.sessions.suggestTitle(sessionId,owner,agentId,text); },measured=>{data=measured;});
        if(!data)throw Error("usage_events_unavailable");
        const turn = {...base,...data};
        if (options.environments.execution === "native" && !edgeIdentity && !externals.has(agentId))
          await enrich(homedir(), turn).catch(() => { /* Missing local evidence must never discard usage. */ });
        usage.record(turn);
        if(timing.status==="completed" && !history.erased(owner,agentId,sessionId))
          partners.sessions.used(owner,agentId,sessionId,size,timing.at);
      }catch(e){
        usage.record({...base,...emptyMeasurement(),state:"failed"});
        throw e;
      }
    },
    async (agentId, sessionId, reference) => {
      const ledger = (await routerOf(agentId))?.communication?.ledger;
      const display = ledger?.eventByKey(sessionId, "work:" + reference)?.body.display as { threadOpening?: { asked?: string; supplements?: string[] } } | undefined;
      const opening = display?.threadOpening;
      return opening && [opening.asked, ...opening.supplements ?? []].filter(Boolean).join("\n");
    });
  const nativeRelay = new NativeRelay(businessStore, {
    beforePoll: () => completedTurns.idle(),
    erased: (owner, agent, session) => history.erased(owner, agent, session),
    partners: agentId => options.nativeWork.partnerTools ? environments.readyBindings(agentId).filter(b => kernelProfile(b.kernel).backgroundEvents).flatMap(b => {
      try { return [{ agentId: b.agentId, owner: router.service.agent(b.agentId).owner, operationId: b.operationId, runtimeId: b.runtimeId }]; }
      catch { return []; }
    }) : [],
    host: partner => new HttpAgentHost(environments.http(partner.agentId, partner.operationId, false, { activity: false })),
    sessions,
    publicSession: (owner, agentId, hostSessionId) => completedTurns.publicSession(owner, agentId, hostSessionId),
    touch: agentId => environments.touch(agentId),
    onIdle: agentId => environments.checkNativeUpdate(agentId),
    record: (owner, agentId, sessionId, source, text) => history.append(owner, agentId, sessionId, source, text),
  });
  environments.nativeThreadsIdle = agentId => nativeRelay.threadsIdle(agentId);
  completedTurns.onAlias = agentId => nativeRelay.aliasChanged(agentId);
  const routerOf = (agentId: string) => router.service.runtime(agentId).then(r => r.extension, () => undefined);
  /** A partner's duty and kernel: recorded with its environment, or with it and its computer. */
  const duty = (agentId: string) => {
    const description = router.service.agent(agentId).description;
    return description === undefined ? externals.duty(agentId) ?? environments.duty(agentId) : description ?? undefined;
  };
  const kernel = (agentId: string) => externals.kernel(agentId) ?? environments.kernel(agentId);
  const partners = new Partners(businessStore, {
    schedule: id => {
      const trigger = proactive.source(id);
      if (!trigger?.executionSessionId) return;
      const { rule } = trigger;
      const expiresAt = trigger.deadlineAt;
      if (!expiresAt) return;
      const admission = { kind: "schedule" as const, owner: rule.owner, agentId: rule.agentId, reference: id, expiresAt,
        maxToolCalls: rule.maxToolCalls, toolGrants: { connectedApps: { connections: rule.connections, operations: rule.operations } } };
      if (!proactive.allows(admission) || Date.parse(expiresAt) <= Date.now()) return;
      return { admission, sessionId: trigger.executionSessionId, goal: rule.goal };
    },
    guards,
    fileCapabilities: async agentId => guards.files(agentId, await externals.supportsFiles(agentId)),
    agents: owner => router.service.agents(owner),
    create: (owner, name) => router.service.create(owner, name),
    sessions,
    conversations: async agentId => (await routerOf(agentId))?.communication,
    // Router keeps the conversation ledger here, including for a disconnected external Host.
    threadLedger: (owner, agentId) => {
      try { return router.service.hubs.hub(owner).resolve(`dm:${agentId}`).ledger; }
      catch (error) {
        if (error instanceof RouterError && error.message === "agent_ledger_unavailable") return undefined;
        throw error;
      }
    },
    threadActivity: (owner, agentId, id) => {
      const chat = router.service.hubs.hub(owner).summary(`obs:${agentId}:${id}`, router.service.persons.ensurePerson(owner, owner));
      return !!(chat?.activeTurns || chat?.pendingCards || chat?.unread);
    },
    readThread: (owner, agentId, id, seq) => router.service.hubs.hub(owner).read(
      `obs:${agentId}:${id}`, router.service.persons.ensurePerson(owner, owner), seq).readSeq,
    turnEnded: async (agentId, taskId) => (await router.service.runtime(agentId)).extension?.sessions?.turnEnded(taskId) ?? false,
    duty: agentId => duty(agentId),
    environmentHolder: agentId => environments.sharedFrom(agentId) ?? agentId,
    kernel: agentId => kernel(agentId),
    kernels: agentId => environments.kernels(agentId),
    presence: (owner, agentId) => externals.presence(agentId) ?? environmentPresence(environments.summary(owner, agentId)?.state),
    dismissed: (owner, agentId) => externals.unpair(owner, agentId),
    assertShareable: (owner, holder, kernel, mode) => environments.assertShareable(owner, holder, kernel, mode),
    share: (owner, agentId, holder, duty, kernel, mode) => environments.beginShared(owner, agentId, holder, duty, kernel, mode),
    setPermissionMode: (owner, agentId, mode) => environments.setPermissionMode(owner, agentId, mode),
    permissionMode: agentId => environments.permissionMode(agentId),
    permissionModes: (owner, agentId) => environments.liveModes(owner, agentId),
    models: (owner, agentId) => modelSettings.view(owner, agentId),
    effortSetting: agentId => modelSettings.effortSetting(agentId),
    kernelModels: (owner, agentId, kernel) => { assertOwned(owner, agentId); return kernelModels(agentId, kernel); },
    // A partner whose own runtime was not read yet uses what was read of its kernel in its environment.
    defaultModel: agentId => {
      const holder = environments.sharedFrom(agentId) ?? agentId, kernel = environments.kernel(agentId);
      return modelSettings.defaultModel(agentId) ?? (kernel !== undefined && kernel !== environments.kernel(holder)
        ? modelSettings.kernelDefaultModel(holder, kernel) : modelSettings.defaultModel(holder));
    },
    steerThread: async (owner, agentId, sessionId, turnId, text, key, forwarded, attachmentSource) => {
      router.service.owned(agentId, owner);
      const ext = (await router.service.runtime(agentId)).extension;
      if (!ext?.control) return "unsupported";
      const result = await ext.control.steer(sessionId, turnId, { personId: router.service.persons.ensurePerson(owner, owner), idempotencyKey: key, text, display: { forwarded }, deliveryText: forwardUpdate(text, forwarded.supplements), attachmentSource });
      return result.status === "accepted" && result.event.body.steerStatus === "queued" ? "queued" : result.status;
    },
    answerCard: async (owner, agentId, cardId, answer) => {
      router.service.owned(agentId, owner);
      const control = (await router.service.runtime(agentId)).extension?.control;
      if (!control) throw new RouterError("host_sessions_unavailable", 409);
      return control.answer(cardId, answer);
    },
    closeApprovals: async (agentId, runId, withdraw) => { if (connectorAccounts.configured) await closeRunApprovals(businessStore, connectorAccounts, agentId, runId, withdraw); },
    opening: (owner, agentId, contextId) => history.opening(owner, agentId, contextId),
    rounds: (owner, agentId, contextId, count) => history.last(owner, agentId, contextId, count),
  });
  const ownerWork: NonNullable<typeof router.service.ownerWork> & { readTargets: Partners["reportTargets"] } = {
    readTargets: partners.reportTargets.bind(partners),
    allows(owner, agentId, id) {
      const session = partners.sessions.get(id);
      return session?.owner === owner && session.agentId === agentId;
    },
    validate: assertThreadText,
    record(id, event, withdrawn) {
      const key = event.idempotencyKey ?? undefined;
      if (withdrawn) partners.sessions.withdraw(id, key, !!(event.body.display as { threadOpening?: unknown } | undefined)?.threadOpening);
      else partners.sessions.said(id, String(event.body.text ?? "").trim() || "附件", Date.now(), key);
    },
  };
  router.service.ownerWork = ownerWork;
  business.setAdmissionValidator(admission => {
    const partner = partners.allows(admission);
    if (partner !== undefined) return partner;
    if (admission.kind !== "schedule") return true;
    const id = partners.scheduleId(admission);
    return !!id && proactive.allows(admission, id);
  });
  business.setPartnerTools((agentId, owner) => new NativePartnerTools(owner, agentId, partners,
    facts, proactive, options.nativeWork.partnerTools, { history, miniApps, permissionMode: () => environments.permissionMode(agentId) }));
  business.onCompleted(turn => {
    if(!turn.outcome || turn.outcome==="completed")partners.turnCompleted(turn.admission);
    completedTurns.enqueue(turn);
  });
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustedProxies ?? false);
  app.get("/oauth/callback", rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    if (!connectorRuntime) throw new RouterError("connector_service_not_configured", 503);
    await connectorRuntime.callback(req, res);
  });
  // The console only reads its own files; product and Router routes keep their own handlers.
  if (serving.webRoot) app.use(webConsole(serving.webRoot));
  const product = express.Router();
  product.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: "draft-8", legacyHeaders: false }));
  // What the owner writes in a thread is as long as a message in a partner's conversation may be, and a thread opened on a message carries that message.
  product.use(/^\/agents\/[^/]+\/sessions(\/[^/]+\/(?:messages|turns\/[^/]+\/(?:steer|cancel)|events\/[^/]+\/redact|cards\/[^/]+\/answer))?$/, express.json({ limit: "64kb" }));
  product.use(["/agents/:id/workspace", "/apps/:id/call"], express.json({ limit: "2mb" }));
  product.use(express.json({ limit: "16kb" }));
  product.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  product.get("/info", (req, res) => res.json(edgeIdentity ? { login: "edge", logoutUrl: "/cdn-cgi/access/logout" } : {
    login: "local", desktop: serving.desktopProof?.(req.query.desktopChallenge),
  }));
  product.use(async (req, res, next) => {
    const principal = await authenticateRequest(req);
    res.locals.principal = principal; res.locals.owner = principal.ownerId;
    next();
  });
  // A partner on the owner's computer has its own kernel, model, memory, skills and files, and nothing of Mau's:
  // an opted-in link also exposes its regular thread routes.
  product.use("/agents/:id", (req, res, next) => {
    if (externals.supportsSessions(String(req.params.id)) && /^\/sessions(?:\/[^/]+\/(?:messages|turns\/[^/]+\/(?:steer|cancel)|events\/[^/]+\/redact|cards\/[^/]+\/answer))?$/.test(req.path)) return next();
    if (externals.isOwned(res.locals.owner, String(req.params.id)) && !/^\/(?:dismiss|restore|files|device(?:\/pair)?)?$/.test(req.path))
      throw new RouterError("not_available_for_external_partner", 409);
    next();
  });
  product.get("/account", (req, res) => {
    const principal = res.locals.principal as OwnerPrincipal, { ownerId, personId, via, email, expiresAt } = principal;
    // Shown only: what the access token sent with a service token's request would let it do.
    const token = tokens.describe(principal, req);
    res.json({ owner: ownerId, ...(personId ? { person: { id: personId, name: router.service.persons.person(personId)?.displayName ?? ownerId } } : {}),
      via: via ?? "bearer", ...(email ? { email } : {}), ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}), ...(token ? { token } : {}) });
  });
  // Access tokens are the owner's alone: a service token without owner access is refused here whatever it was
  // granted, so no token and no scope of a route can create or revoke one.
  const tokenOwner = (res: express.Response) => {
    if ((res.locals.principal as OwnerPrincipal).operator) throw new RouterError("owner_sign_in_required", 403);
    return res.locals.owner as string;
  };
  const ownerLedgers = (owner: string) => router.service.agents(owner).map(({ id }) => router.service.hubs.hub(owner).resolve(`dm:${id}`));
  const restart = serving.restart && new LocalRestart(businessStore, serving.restart, ownerLedgers);
  product.get("/usage", async (req,res) => {
    const owner = tokenOwner(res);
    const { scope, range, from, to } = z.object({ scope: z.enum(["mau","all"]).default("mau"),
      range: z.enum(["24h","7d","30d","custom"]).default("24h"), from: z.string().optional(), to: z.string().optional() }).parse(req.query);
    if (range !== "custom" && (from != null || to != null)) throw new RouterError("invalid_usage_range", 400);
    const period = range === "custom" ? { from: from ?? "", to: to ?? "" } : range;
    const report = await usage.report(owner, period, owner === localOwner(config.serverName) ? scope : "mau").catch(error => {
      if (error instanceof InvalidUsageRange) throw new RouterError("invalid_usage_range", 400);
      throw error;
    });
    const names = new Map(router.service.agents(owner).map(agent => [agent.id,agent.name]));
    res.set("Cache-Control","no-store").json({ ...report,
      agents: report.agents.map(agent => ({ ...agent, name: names.get(agent.agentId) })),
      topics: report.topics.map(({ agentId, sessionId, peak, main }) => {
        const session = partners.sessions.get(String(sessionId));
        const title = session?.owner === owner && session.agentId === agentId ? session.title : undefined;
        return { agentId, peak, main: !!main, title, name: names.get(String(agentId)) };
      }) });
  });
  let stopMonitoring: (() => void) | undefined;
  let stopUpdates: (() => void) | undefined;
  product.get("/local/update", (_req, res) => {
    const owner = tokenOwner(res);
    const sourceBuild = serving.restart?.sourceTarget?.();
    res.json({ ...(sourceBuild && { sourceBuild }), receipt: restart?.receipt(owner), ...(serving.updates?.status() ?? { status: "unavailable" }), pid: serving.restart?.pid, restarting: restart?.pending });
  });
  product.get("/local/idle", (_req,res) => {
    const idle = ownerLedgers(tokenOwner(res)).every(({ledger}) => ledger.sessions().every(({sessionKey}) => {
      const { queuedInputs, activeTurns } = ledger.busy(sessionKey);
      return !queuedInputs.length && !activeTurns.length;
    }));
    res.json({idle});
  });
  product.get("/local/restart/:id", (req, res) => {
    const receipt = restart?.receipt(tokenOwner(res), String(req.params.id));
    if (!receipt) throw new RouterError("restart_receipt_not_found", 404);
    res.json(receipt);
  });
  product.post("/local/restart", (req, res) => {
    const owner = tokenOwner(res);
    if (!restart) throw new RouterError("restart_unavailable", 409);
    const { pid, fromHost, expected, expectedServer } = apiInput.restart.parse(req.body);
    res.status(202).json(restart.request(owner, pid, fromHost, expected, expectedServer));
  });
  product.get("/tokens", (_req, res) => res.json({ data: tokens.list(tokenOwner(res)) }));
  product.post("/tokens", (req, res) => res.status(201).json(tokens.create(tokenOwner(res), req.body)));
  product.delete("/tokens/:id", (req, res) => { tokens.revoke(tokenOwner(res), String(req.params.id)); res.status(204).end(); });
  product.get("/reference", (_req, res) => res.json(apiReference()));
  product.get("/proactive", (req, res) => res.json({ data: req.query.summary === "1" ? proactive.overview(res.locals.owner) : proactive.list(res.locals.owner) }));
  product.post("/proactive/:id/limit", async (req, res) => {
    const { expectedVersion, maxRunsPerDay } = apiInput.ruleLimit.parse(req.body);
    res.json(await proactive.limit(res.locals.owner, String(req.params.id), expectedVersion, maxRunsPerDay));
  });
  product.post("/proactive", async (req, res) => res.status(201).json(await proactive.save(res.locals.owner, req.body)));
  product.put("/proactive/:id", async (req, res) => {
    const { expectedVersion, rule } = apiInput.ruleUpdate.parse(req.body);
    res.json(await proactive.save(res.locals.owner, rule, String(req.params.id), expectedVersion));
  });
  product.delete("/proactive/:id", async (req, res) => {
    await proactive.remove(res.locals.owner, String(req.params.id));
    res.json({ status: "deleted" });
  });
  product.get("/proactive/:id", (req, res) => res.json(proactive.rule(res.locals.owner, String(req.params.id))));
  product.get("/proactive/:id/runs", (req, res) => res.json({ data: proactive.runs(res.locals.owner, String(req.params.id)), notifications: proactive.notices(res.locals.owner, String(req.params.id)) }));
  product.post("/proactive/:id/state", async (req, res) => {
    const { status } = apiInput.ruleState.parse(req.body);
    res.json(await proactive.state(res.locals.owner, String(req.params.id), status));
  });
  product.post("/proactive/:id/run", async (req, res) => {
    const { requestId } = apiInput.ruleRun.parse(req.body);
    res.status(202).json(await proactive.runNow(res.locals.owner, String(req.params.id), requestId));
  });
  product.post("/proactive/:id/cancel", async (req, res) => { apiInput.empty.parse(req.body); await proactive.cancel(res.locals.owner, String(req.params.id)); res.json({ status: "requested" }); });
  product.get("/agents/:id/memory", async (req, res) => res.json(await facts.readAsync(res.locals.owner, String(req.params.id))));
  product.post("/agents/:id/memory", (req, res) => res.json(facts.mutate(res.locals.owner, String(req.params.id), req.body, { origin: "owner" })));
  product.get("/agents/:id/memory/mutations", (req, res) => res.json({ data: facts.mutations(res.locals.owner, String(req.params.id)) }));
  product.post("/agents/:id/memory/mutations/seen", (req, res) => {
    const { through } = apiInput.memorySeen.parse(req.body);
    res.json(facts.markSeen(res.locals.owner, String(req.params.id), through));
  });
  product.post("/agents/:id/memory/mutations/:mutationId/undo", (req, res) => {
    apiInput.empty.parse(req.body); res.json(facts.undo(res.locals.owner, String(req.params.id), String(req.params.mutationId)));
  });
  product.post("/agents/:id/memory/search", (req, res) => res.json(history.search(res.locals.owner, String(req.params.id), historyQuery.parse(req.body))));
  product.post("/agents/:id/memory/history/import", async (req, res) => {
    const input = apiInput.historyImport.parse(req.body);
    const page = await (await sessions(res.locals.owner, String(req.params.id))).history(input.sessionId, { limit: 100, itemsView: "full", sortDirection: "asc", ...(input.cursor ? { cursor: input.cursor } : {}) });
    res.json(await history.importBatches(res.locals.owner, String(req.params.id), input.sessionId, page));
  });
  product.get("/agents/:id/memory/pending", (req, res) => res.json({ data: facts.pending(res.locals.owner, String(req.params.id)) }));
  product.post("/agents/:id/memory/pending/:pendingId/approve", (req, res) => {
    apiInput.empty.parse(req.body); res.json(facts.approve(res.locals.owner, String(req.params.id), String(req.params.pendingId)));
  });
  product.post("/agents/:id/memory/pending/:pendingId/discard", (req, res) => {
    apiInput.empty.parse(req.body); res.json(facts.discard(res.locals.owner, String(req.params.id), String(req.params.pendingId)));
  });
  product.post("/agents/:id/native/discover", async (req, res) => { apiInput.empty.parse(req.body); res.json(await (await sessions(res.locals.owner, String(req.params.id))).discover()); });
  product.get("/agents/:id/native/commands", async (req, res) => {
    const owner = res.locals.owner as string, id = String(req.params.id);
    router.service.owned(id, owner);
    const environment = environments.summary(owner, id);
    if (environment && environment.state !== "ready") { res.json({ commands: [] }); return; }
    const runtime = await routerOf(id);
    let source: unknown;
    if (runtime?.sessions && kernel(id) === "claude") {
      const discovery = z.object({ native: z.object({ commands: z.unknown().optional() }).optional() }).parse(await runtime.sessions.discover());
      source = discovery.native?.commands;
    } else if (runtime?.sessions && runtime.communication && kernel(id) !== "codex") {
      const ledger = runtime.communication.ledger;
      const dm = ledger.sessions().find(row => row.kind === "owner_main" && !row.archived);
      const context = dm && ledger.contextFor(dm.sessionKey);
      if (context && runtime.sessions.hasSession(context)) {
        const value = await runtime.sessions.native(context, { action: "commands" });
        source = z.object({ commands: z.unknown().optional() }).parse(value).commands;
      }
    }
    const commands = new Map<string, { name: string; description: string }>();
    for (const item of Array.isArray(source) ? source : []) {
      const raw = typeof item === "string" ? { name: item } : item;
      if (!raw || typeof raw.name !== "string") continue;
      const name = raw.name.replace(/^\//, "");
      if (!/^[\p{L}\p{N}_:-]{1,128}$/u.test(name) || /^(new|clear)$/i.test(name)) continue;
      const description = [raw.description, raw.argumentHint ?? raw.input?.hint].filter(v => typeof v === "string").join(" ").slice(0, 500);
      commands.set(name, { name, description });
    }
    res.json({ commands: [...commands.values()] });
  });
  product.get("/agents/:id/native/skills", async (req, res) => res.json(await (await sessions(res.locals.owner, String(req.params.id))).skills()));
  product.post("/agents/:id/native/skills", async (req, res) => {
    const { path, enabled } = apiInput.skillState.parse(req.body);
    res.json(await (await sessions(res.locals.owner, String(req.params.id))).configureSkill(path, enabled));
  });
  product.get("/agents/:id/native/memory", async (req, res) => res.json(await (await sessions(res.locals.owner, String(req.params.id))).memoryStatus()));
  product.get("/agents/:id/work-sessions/:sessionId/memory", async (req, res) => res.json(await (await sessions(res.locals.owner, String(req.params.id))).readMemory(String(req.params.sessionId))));
  product.post("/agents/:id/work-sessions/:sessionId/memory", async (req, res) => {
    const { mode } = apiInput.sessionMemoryMode.parse(req.body);
    res.json(await (await sessions(res.locals.owner, String(req.params.id))).memoryMode(String(req.params.sessionId), mode));
  });
  product.get("/apps", async (_req, res) => {
    const directory = await listApps(dependencies.apps, res.locals.owner);
    const local = miniApps.list(res.locals.owner);
    res.json({ configured: directory.configured || local.length > 0, data: [...local, ...directory.data] });
  });
  product.get("/apps/:id", (req, res) => res.json(miniApps.view(res.locals.owner, String(req.params.id))));
  product.delete("/apps/:id", async (req, res) => {
    const version = z.coerce.number().int().positive().parse(req.query.version);
    res.json(await miniApps.remove(res.locals.owner, String(req.params.id), version));
  });
  product.post("/apps/:id/call", async (req, res) => res.json(await miniApps.call(res.locals.owner, String(req.params.id), req.body)));
  product.get("/connector-accounts", async (_req, res) => {
    const result = await connectorAccounts.list(res.locals.owner);
    res.json({ ...result, ...(serving.connectorError && { reason: serving.connectorError }), data: result.data.map(account => {
      const assignedAgents = connectedApps.assigned(res.locals.owner, account.id)
        .filter(id => router.service.agents(res.locals.owner).some(agent => agent.id === id));
      return { ...account, ...(assignedAgents.length ? { assignedAgents } : {}) };
    }) });
  });
  product.post("/mailboxes", async (req, res) => {
    const owner = tokenOwner(res);
    const { replace, ...input } = apiInput.mailbox.parse(req.body);
    res.json(await connectorAccounts.enroll(owner, "mail", input, replace));
  });
  product.post("/remote-servers", async (req, res) => {
    const { replace, ...input } = apiInput.remoteServer.parse(req.body);
    res.json(await connectorAccounts.enroll(tokenOwner(res), "remote", input, replace));
  });
  // Unified 飞书 entry, step 2: hand the app of the Agent's Feishu chat channel to the owner's Feishu connection.
  product.post("/connector-accounts/:id/feishu-application", async (req, res) => {
    const { agentId } = apiInput.feishuApplication.parse(req.body);
    const owner = res.locals.owner as string, agent = router.service.owned(agentId, owner), id = String(req.params.id);
    if (!connectedApps.assigned(owner, id).includes(agentId)) throw new RouterError("connector_not_assigned_to_agent", 409);
    const application = chatChannelApplication(router.connections.configuration(agent)?.connections, router.connections.agentDirectory(agentId));
    res.json(await connectorAccounts.provideApplication(owner, id, application));
  });
  // Owner settings per operation (allow, ask, deny); the connector service enforces them on every call.
  product.get("/connector-accounts/:id/policy", async (req, res) => res.json(await connectorAccounts.policy(res.locals.owner, String(req.params.id))));
  product.put("/connector-accounts/:id/policy", async (req, res) =>
    res.json(await connectorAccounts.setPolicy(res.locals.owner, String(req.params.id), policySettingsSchema.parse(req.body))));
  product.post("/connector-accounts/:id/policy/reset", async (req, res) => {
    apiInput.empty.parse(req.body ?? {});
    res.json(await connectorAccounts.resetPolicy(res.locals.owner, String(req.params.id)));
  });
  // A browser connection's site permissions: open new sites directly or ask first, and the always-allowed sites.
  product.get("/connector-accounts/:id/access", async (req, res) => res.json(await connectorAccounts.siteAccess(res.locals.owner, String(req.params.id))));
  product.put("/connector-accounts/:id/access", async (req, res) =>
    res.json(await connectorAccounts.setSiteAccess(res.locals.owner, String(req.params.id), siteAccessInputSchema.parse(req.body))));
  product.post("/connector-accounts/:id/:action", async (req, res) => {
    const action = z.enum(["check", "connect", "complete", "disconnect"]).parse(req.params.action);
    // Connect may name operations whose missing scopes to add; every other action takes no input.
    const input = action === "connect" ? connectInputSchema.parse(req.body ?? {}) : (apiInput.empty.parse(req.body), {});
    const id = String(req.params.id);
    const owner = res.locals.owner as string;
    const result = await connectorAccounts.action(owner, id, action, input);
    if (result.removed) {
      for (const agent of connectedApps.assigned(owner, id))
        connectedApps.assign(owner, agent, connectedApps.connections(agent, owner).filter(item => item !== id));
    }
    if (result.authorizationUrl) connectorRuntime?.bind(result.authorizationUrl, res);
    res.json(result);
  });
  const starter = new StarterTeams(businessStore, environments, modelSettings, router.service,
    id => !!partners.dismissedAt(id), options.environments.execution === "native", options.nativeWork.partnerTools,
    edgeIdentity ? undefined : localOwner(config.serverName));
  const webOwner = (req: express.Request, res: express.Response) =>
    !res.locals.principal.operator && res.locals.principal.via !== "edge-service" &&
    req.get("sec-fetch-site") === "same-origin" && !!req.get("origin");
  product.get("/preferences", (_req,res) => res.json(preferenceView(businessStore,res.locals.owner)));
  product.patch("/preferences", (req,res) => {
    res.json(patchPreferences(businessStore,res.locals.owner,req.body,webOwner(req,res)));
  });
  product.get("/doctor", async (req,res) => res.json(await starter.doctor(res.locals.owner,req.query.refresh==="1")));
  product.get("/starter-teams/plan", async (req,res) => res.json(await starter.plan(res.locals.owner,req.query.refresh==="1")));
  product.post("/starter-teams/apply", async (req,res) => res.json(await starter.apply(res.locals.owner,req.body)));
  product.post("/starter-teams/login", async (req,res) => {
    res.json(await starter.openLoginTerminal(res.locals.owner, req.body, webOwner(req,res)));
  });
  product.get("/onboarding", (_req,res) => res.json(starter.view(res.locals.owner)));
  product.post("/onboarding/permission", async (req,res) =>
    res.json(await starter.choosePermission(tokenOwner(res), req.body, webOwner(req,res))));
  product.post("/onboarding/action", (req,res) => res.json(starter.action(res.locals.owner,req.body)));
  product.get("/options", (_req, res) => res.json({
    environments: environments.profiles(res.locals.owner).map(profile =>
      ({ id: profile.id, label: profile.label, kernel: profile.kernel, kernels: [profile.kernel, ...profile.otherKernels.map(other => other.kernel)], permissionModes: environments.plannedModes(profile) })),
  }));
  const summary = (owner: string, id: string) => ({
    ...router.connections.summary(router.service.owned(id, owner)),
    kind: externals.has(id) ? "external" as const : "managed" as const,
    ...(options.nativeWork.partnerTools && !externals.has(id) ? { canDiscuss: true } : {}),
    duty: duty(id) ?? null,
    // The figure the owner chose for it in the console, which knows the figures there are.
    figure: businessStore.get<{ figure: string }>("partner_figures", id)?.figure ?? null,
    kernel: kernel(id) ?? null,
    contextReported: partners.sessions.uses(id, 1)[0]?.tokens !== undefined,
    permissionSemantics: externals.has(id) ? null : permissionSemantics(kernel(id) ?? "", environments.permissionMode(id)),
    permissionMode: externals.has(id) ? null : environments.permissionMode(id),
    environment: environments.summary(owner, id),
    ...(externals.has(id) ? externals.view(owner, id) : {}),
    dismissed: partners.dismissedAt(id) ?? null,
  });
  product.get("/agents", (_req, res) => res.json({ data: router.service.agents(res.locals.owner).map(a => summary(a.owner, a.id)) }));
  product.post("/agents", async (req, res) => {
    const input = apiInput.newAgent.parse(req.body), owner = res.locals.owner as string;
    if ("kind" in input) {
      const ownership = externals.creatable(input.ownership);
      const agent = await router.service.create(owner, input.name);
      externals.register(owner, agent.id, ownership, input.duty, !environments.summary(owner, agent.id) && !hostOf(owner, agent.id));
      // The partner has a conversation before it has a computer: what the owner writes meanwhile waits for the pairing.
      if (!router.connections.configuration(agent)) await router.connections.edit(owner, agent.id, () => undefined);
      res.status(201).json({ ...summary(owner, agent.id), pairing: externals.pair(owner, agent.id) }); return;
    }
    // Asked again for a name that exists, Router answers with that partner: one on the owner's computer gets no environment.
    if (router.service.agents(owner).some(agent => agent.name.normalize() === input.name && externals.has(agent.id))) throw new RouterError("not_available_for_external_partner", 409);
    const permission = recruitmentMode(businessStore, owner, input.permissionMode);
    if ("shareWith" in input) {
      await environments.assertShareable(owner, input.shareWith, input.kernel, permission);
      const agent = await router.service.create(owner, input.name);
      await environments.beginShared(owner, agent.id, input.shareWith, input.duty, input.kernel, permission);
      res.status(202).json(summary(owner, agent.id)); return;
    }
    const profile = environments.profiles(owner).find(p => p.id === input.profileId);
    if (!profile) throw new RouterError("environment_profile_not_assigned", 403);
    const agent = await router.service.create(owner, input.name);
    await environments.begin(owner, agent.id, input.profileId, input.duty, permission);
    res.status(202).json(summary(owner, agent.id));
  });
  const nativePartner = (owner: string, id: string) => {
    router.service.owned(id, owner);
    if (externals.has(id) || environments.options.execution !== "native" || !environments.kernel(id))
      throw new RouterError("kernel_switch_native_only", 409);
  };
  product.get("/agents/:id/kernels", async (req, res) => {
    const id = String(req.params.id), owner = res.locals.owner;
    nativePartner(owner, id);
    const report = await starter.doctor(owner, req.query.refresh === "1", true);
    res.json({ canOpenTerminal: starter.canOpenTerminal(owner) && !res.locals.principal.operator, kernels: environments.kernels(id).map(kernel => report.kernels.find(k => k.kernel === kernel)
      ?? { kernel, installed:false, auth:"unknown" }) });
  });
  // Only the Router host commits a switch. Record cleanup before editing so a crash
  // on either side of that commit can be resolved using the committed kernel.
  type KernelCleanup = { owner:string; target:string; effort:string };
  const kernelChanges = "kernel_changes";
  const finishSwitch = async (id: string, change: KernelCleanup) => {
    if (router.service.agents(change.owner).some(agent => agent.id === id) && environments.kernel(id) === change.target) {
      const work = await sessions(change.owner, id);
      const settings = {...work.defaultSettings()};
      for (const key of ["model", "effort", change.effort, "thinkingLevel", "serviceTier", "fastMode"]) delete settings[key];
      work.setDefaultSettings(settings);
      starter.syncKernel(change.owner, id, change.target);
    }
    businessStore.delete(kernelChanges, id);
  };
  product.post("/agents/:id/kernel", async (req, res) => {
    const owner = tokenOwner(res), id = String(req.params.id);
    nativePartner(owner, id);
    const { kernel: target } = apiInput.switchKernel.parse(req.body);
    const work = await sessions(owner, id);
    const checkIdle = () => {
      const { ledger } = router.service.hubs.hub(owner).resolve("dm:" + id);
      if (partners.busyForKernelChange(owner, id) ||
          proactive.list(owner).some(rule => rule.agentId === id && rule.activeRun) ||
          work.hasActiveRuns() ||
          ledger.sessions().some(({sessionKey}) => {
            const busy = ledger.busy(sessionKey);
            return busy.activeTurns.length || busy.queuedInputs.length || ledger.pendingCards(sessionKey);
          })) throw new RouterError("kernel_switch_busy", 409);
    };
    const change = {owner, target, effort:modelSettings.effortSetting(id)};
    let prepared = false;
    const result = await environments.switchKernel(owner, id, target, checkIdle, async () => {
      const command = (await installedKernels()).commands[target];
      if (!command || await probeLogin(target,command) !== "authenticated") throw new RouterError("environment_kernel_not_ready", 409);
    }, () => {
      businessStore.set(kernelChanges, id, change);
      prepared = true;
    }, () => finishSwitch(id, change)).catch(async error => {
      // Router can reject the edit after its callback. Resolve our own intent only.
      if (prepared) await finishSwitch(id, change);
      throw error;
    });
    res.json(result);
  });
  product.get("/agents/:id/permission-modes", async (req, res) =>
    res.json(await environments.liveModes(res.locals.owner, String(req.params.id))));
  product.get("/agents/:id", (req, res) => res.json(summary(res.locals.owner, String(req.params.id))));
  product.patch("/agents/:id", async (req, res) => {
    const owner = res.locals.owner as string, id = String(req.params.id);
    const { name, duty, permissionMode, figure } = apiInput.partnerEdit.parse(req.body);
    if (permissionMode !== undefined) {
      if (externals.has(id)) throw new RouterError("not_available_for_external_partner", 409);
      await environments.setPermissionMode(owner, id, permissionMode);
    }
    if (figure !== undefined) {
      router.service.owned(id, owner);
      if (figure === null) businessStore.delete("partner_figures", id); else businessStore.set("partner_figures", id, { figure });
    }
    if (name !== undefined || duty !== undefined)
      router.service.updateProfile(owner, id, { ...(name !== undefined ? { name } : {}), ...(duty !== undefined ? { description: duty } : {}) });
    res.json(summary(owner, id));
  });
  // Dismissing archives a partner: everything it has is kept, and it leaves the roster until it is restored.
  for (const action of ["dismiss", "restore"] as const) product.post(`/agents/:id/${action}`, async (req, res) => {
    apiInput.empty.parse(req.body);
    const owner = res.locals.owner as string, id = router.service.owned(String(req.params.id), owner).id;
    if (action === "dismiss") await partners.archive(owner, id, "owner"); else partners.restore(owner, id);
    res.json(summary(owner, id));
  });
  // The computer paired with a partner that is an agent on it.
  product.get("/devices", (_req, res) => {
    const owner = res.locals.owner as string, names = new Map(router.service.agents(owner).map(agent => [agent.id, agent.name]));
    res.json({ data: externals.list(owner).flatMap(({ agentId, ...view }) => names.has(agentId) ? [{ partner: { id: agentId, name: names.get(agentId)! }, ...view }] : []) });
  });
  const externalFileTarget = (req: express.Request, res: express.Response) => {
    const owner = tokenOwner(res);
    if (res.locals.principal.via === "edge-service") throw new RouterError("owner_sign_in_required", 403);
    const id = router.service.owned(String(req.params.id), owner).id;
    if (!externals.isOwned(owner, id)) throw new RouterError("partner_not_external", 409);
    return id;
  };
  product.get("/agents/:id/files", (req, res) => {
    res.json(guards.settings(externalFileTarget(req, res)));
  });
  product.patch("/agents/:id/files", (req, res) => {
    const id = externalFileTarget(req, res);
    if (!webOwner(req, res) || (res.locals.principal.via === "bearer" && req.get("origin") !== req.protocol + "://" + req.get("host")))
      throw new RouterError("human_confirmation_required", 403);
    res.json(guards.changeSettings(id, req.body));
  });
  product.get("/agents/:id/device", (req, res) => {
    const owner = res.locals.owner as string;
    res.json(externals.view(owner, router.service.owned(String(req.params.id), owner).id));
  });
  product.post("/agents/:id/device/pair", (req, res) => {
    apiInput.empty.parse(req.body);
    const owner = res.locals.owner as string;
    res.json(externals.pair(owner, router.service.owned(String(req.params.id), owner).id));
  });
  product.delete("/agents/:id/device", async (req, res) => {
    const owner = res.locals.owner as string, id = router.service.owned(String(req.params.id), owner).id;
    // Refused for a partner of another kind.
    externals.view(owner, id);
    await externals.unpair(owner, id);
    res.status(204).end();
  });
  product.get("/partners", async (_req, res) => res.json({ data: await partners.list(res.locals.owner) }));
  product.get("/partners/messages", (req, res) => {
    const filter = z.object({ agentId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).strict().parse(req.query);
    res.json({ data: partners.messages(res.locals.owner, filter) });
  });
  // The sessions a partner works in beside its conversation with the owner: one for each piece of work a partner sent it.
  // Resolve the workspace from the owned environment and a run on that Host. In a cloud sandbox the run must be on the
  // Agent's current runtime. Local history can name a runtime retired during an upgrade.
  // File traversal, symlinks and stale writes are checked again by Host.
  product.post("/agents/:id/workspace", async (req,res)=>{
    const agentId=router.service.owned(String(req.params.id),res.locals.owner).id;
    const binding=environments.readyBindings().find(b=>b.agentId===agentId);
    if(!binding) throw new RouterError("environment_not_ready",409);
    const {runId,path,save}=apiInput.workspace.parse(req.body);
    const native=options.environments.execution==="native";
    const http=environments.http(agentId,binding.operationId,false,{activity:false});
    const host=new HttpAgentHost(http);
    const run=await host.get(runId);
    if (run.id !== runId) throw new RouterError("workspace_unavailable", 403);
    const runtimeId = workspaceRuntime(run.runtimeId, binding.runtimeId, native ? environments.runtimeIds(agentId) : undefined);
    const {cwd}=z.object({cwd:z.string().min(1)}).parse(await host.inspectRuntime(runtimeId));
    res.json(await workspaceFile({ native, cwd, path, save, endpoint: "/v1/sessions/"+encodeURIComponent(run.sessionId)+"/files",
      request: (endpoint, body) => http.request(endpoint, body === undefined ? undefined : { body }) }));
  });
  product.get("/threads", (req, res) => {
    const id = z.string().regex(/^ps-[a-f0-9]{32}$/);
    const page = z.object({ q: z.string().trim().min(1).max(256).optional(), id: id.optional(),
      before: id.optional(), limit: z.coerce.number().int().min(1).max(100).default(20) })
      .refine(p => !!p.q !== !!p.id).parse(req.query);
    res.json(partners.searchThreads(res.locals.owner as string, page));
  });
  product.get("/agents/:id/sessions", (req, res) => {
    const owner = res.locals.owner as string;
    const page = z.object({ before: z.string().max(160).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query);
    const id = router.service.owned(String(req.params.id), owner).id;
    const threads = partners.threads(owner, id, page);
    const resolved=router.service.hubs.hub(owner).resolve(`dm:${id}`);
    const rules = proactive.list(owner).filter(rule => rule.agentId === id);
    const schedules = (session: string) => rules.filter(rule => rule.targetSessionId === session)
      .map(({ id: ruleId, status, schedule }) => ({ ruleId, status, schedule }));
    const withUsage = (thread: typeof threads.data[number]) => ({ ...thread, schedules: schedules(thread.id), usage: usage.session(owner,id,thread.id,resolved.ledger.contextFor(thread.id)) });
    res.json({ ...threads, mainSessionId: resolved.sessionKey, mainSchedules: schedules(resolved.sessionKey), data: threads.data.map(withUsage), active: threads.active?.map(withUsage),
      mainUsage: usage.session(owner,id,undefined,resolved.ledger.contextFor(resolved.sessionKey)) });
  });
  product.post("/agents/:id/sessions", async (req, res) => {
    const { text, key, quote, attachments } = apiInput.sessionOpen.parse(req.body);
    assertThreadText(text);
    const owner = res.locals.owner as string, id = router.service.owned(String(req.params.id), owner).id;
    try { res.status(202).json(await partners.open(owner, id, text, key, quote, attachments)); }
    catch (error) {
      if (!(error instanceof PartnerError)) throw error;
      throw new RouterError(error.message, error.message === "partner_not_found" ? 404 : 400);
    }
  });
  product.post("/agents/:id/sessions/:sessionId/archive", async (req, res) => {
    const { archived } = apiInput.sessionArchive.parse(req.body);
    const owner = res.locals.owner as string, id = router.service.owned(String(req.params.id), owner).id;
    try { res.json(await partners.archiveThread(owner, id, String(req.params.sessionId), archived)); }
    catch (error) {
      if (!(error instanceof PartnerError)) throw error;
      throw new RouterError(error.message, error.message === "partner_session_not_found" ? 404 : 409);
    }
  });
  product.delete("/agents/:id", async (req, res) => {
    await router.service.delete(res.locals.owner, String(req.params.id));
    res.status(204).end();
  });
  product.post("/agents/:id/ssh", async (req, res) => {
    const { publicKey } = apiInput.sshKey.parse(req.body);
    sshKeyId(publicKey);
    res.json(await environments.prepareSsh(res.locals.owner, String(req.params.id), publicKey));
  });
  product.get("/agents/:id/instructions", (req, res) => res.json(environments.instructions(res.locals.owner, String(req.params.id), options.nativeWork.partnerTools)));
  product.get("/agents/:id/model-settings", async (req, res) => res.json(await modelSettings.view(res.locals.owner, String(req.params.id))));
  product.put("/agents/:id/model-settings", async (req, res) => res.json(await modelSettings.select(res.locals.owner, String(req.params.id), req.body)));
  // What a partner can use of the owner's connector connections. Every call of `connected_apps` reads it, so a change
  const connectors = (owner: string, id: string) => ({ connections: connectedApps.connections(id, owner) });
  product.get("/agents/:id/connectors", (req, res) => {
    const owner = res.locals.owner as string;
    res.json(connectors(owner, router.service.owned(String(req.params.id), owner).id));
  });
  async function setAssignments(owner: string, id: string, connections: string[], managed: string[]) {
    if (connections.length > 64) throw new RouterError("connector_limit", 409);
    const removed = connectedApps.connections(id, owner).filter(previous => managed.includes(previous) && !connections.includes(previous));
    connectedApps.assign(owner, id, connections);
    await Promise.all(removed.map(previous => connectorAccounts.revoke(owner,previous,id)));
  }
  // One switch changes one grant. Resolve the current assignment after any service I/O.
  product.put("/agents/:id/connectors/:connection", async (req, res) => {
    const { enabled } = apiInput.connectorGrant.parse(req.body);
    const owner = res.locals.owner as string, connection = String(req.params.connection);
    const known = await connectorAccounts.list(owner);
    if (!known.data.some(item => item.id === connection)) throw new RouterError("connector_not_found", 400);
    const id = router.service.owned(String(req.params.id), owner).id;
    const next = new Set(connectedApps.connections(id, owner));
    if (enabled) next.add(connection);
    else next.delete(connection);
    await setAssignments(owner, id, [...next], known.data.filter(c => c.managed).map(c => c.id));
    res.json(connectors(owner, id));
  });
  product.put("/agents/:id/connectors", async (req, res) => {
    const { connections } = connectorAssignmentInput.parse(req.body), owner = res.locals.owner as string;
    const id = router.service.owned(String(req.params.id), owner).id, known = (await connectorAccounts.list(owner)).data;
    if (connections.some(connection => !known.some(c => c.id === connection))) throw new RouterError("connector_not_found", 400);
    await setAssignments(owner, id, connections, known.filter(c => c.managed).map(c => c.id));
    res.json(connectors(owner, id));
  });
  product.get("/agents/:id/environment", (req, res) => res.json(environments.summary(res.locals.owner, String(req.params.id)) ?? { state: "unconfigured", busy: false }));
  product.post("/agents/:id/environment", async (req, res) => {
    const { profileId } = apiInput.environment.parse(req.body);
    res.status(202).json(await environments.begin(res.locals.owner, String(req.params.id), profileId));
  });
  product.post("/agents/:id/environment/replace", async (req, res) => {
    const input = apiInput.environmentReplace.parse(req.body);
    res.status(202).json(await environments.replace(res.locals.owner, String(req.params.id), input.profileId, input.expectedOperationId));
  });
  product.post("/agents/:id/environment/rollback", async (req, res) => {
    const input = apiInput.environmentRollback.parse(req.body);
    res.status(202).json(await environments.rollbackReplacement(res.locals.owner, String(req.params.id), input.expectedOperationId));
  });
  product.post("/agents/:id/environment/:action", async (req, res) => {
    apiInput.empty.parse(req.body);
    const action = z.enum(["pause", "resume", "destroy", "reconcile"]).parse(req.params.action);
    res.status(202).json(await environments.action(res.locals.owner, String(req.params.id), action));
  });
  product.use((_req, res) => res.status(404).json({ error: "not_found" }));
  app.use(apiRoot, product);
  app.use(router.app);
  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // What a refused service token would need: the scope of the route, unless it is the owner's alone or not a route.
    const scope = error instanceof RouterError && error.message === "owner_sign_in_required" ? requestScope(req) : undefined;
    // Body parser rejections (malformed JSON, oversized bodies) are client errors.
    const parser = error instanceof Error && "type" in error && "status" in error &&
      typeof error.status === "number" && error.status >= 400 && error.status < 500 ? error.status : undefined;
    if (!(error instanceof RouterError) && !(error instanceof z.ZodError) && parser === undefined)
      process.stderr.write(JSON.stringify({ event: "mau.error", code: "operation_failed",
        message: error instanceof Error ? error.message : String(error) }) + "\n");
    res.status(error instanceof RouterError ? error.status : error instanceof z.ZodError ? 400 : parser ?? 500)
      .json({ error: error instanceof RouterError ? error.message : error instanceof z.ZodError ? "invalid_request"
        : parser === 413 ? "request_too_large" : parser ? "invalid_request" : "operation_failed",
        ...(error instanceof RouterError && error.nativeError !== undefined ? { nativeError: error.nativeError } : {}),
        // Members beside `error`, for example the partners sharing an environment that was asked to be destroyed.
        ...(error instanceof RouterError && error.fields ? error.fields : {}),
        ...(scope && scope !== "owner" ? { scope } : {}),
        // Router's identity errors carry display fields (e.g. `email` for owner_not_configured).
        ...(error instanceof RouterError && "details" in error && error.details && typeof error.details === "object" ? error.details : {}),
        ...(error instanceof MemoryError ? { details: error.details } : {}) });
  });
  const sshServers = new Set<() => void>();
  return { app, router, environments, proactive, miniApps, facts, partners, completedTurns, restart, start: async () => { await connectorRuntime?.start(); await environments.adoptNative(); await router.start();
    for (const {id, value} of businessStore.entries<KernelCleanup>(kernelChanges)) await finishSwitch(id, value);
    stopMonitoring = guards.monitor();
    const known = new Set(router.service.agents().map(agent => agent.id));
    cleaning = cleanRequests(businessStore, async agent => {
      if (!known.has(agent)) return [];
      return (await router.service.runtime(agent)).store.runs.open().map(({ value }) => value);
    }, cleanup.signal).catch(() => console.warn("business_request_cleanup_failed"));
    proactive.start(); completedTurns.start(dependencies.backgroundIntervals?.completedMs);
    stopUpdates = serving.updates?.start(() => preferences(businessStore, localOwner(config.serverName))["updates.auto"], signal=>usage.prices.refresh(signal));
    nativeRelay.start(dependencies.backgroundIntervals?.nativeMs);
    // Restore native activity before the first opportunistic Host upgrade.
    void nativeRelay.tick().then(() => environments.checkNativeUpdate()).catch(() => {});
    if (options.nativeWork.partnerTools) partners.start(dependencies.backgroundIntervals?.partnersMs); },
    // One upgrade listener: Router's ledger event socket (`/_agent-router/v1/web/socket`) first, then SSH, which
    // answers 404 for every other path.
    attach: (server: Server) => { sshServers.add(attachSsh(server, async req => (await authenticateRequest(req)).ownerId,
      (owner, agentId, keyId) => environments.connectSsh(owner, agentId, keyId),
      (req, socket, head) => router.upgrade(req, socket, head))); },
    close: async (mode: "stop" | "restart" = "stop") => {
      // Stop producers before their dependencies. Surface errors only after every store has closed.
      const failures: unknown[] = [];
      const attempt = async (close: () => unknown) => {
        try { await close(); } catch (error) { failures.push(error); }
      };
      try {
        await attempt(() => stopMonitoring?.());
        cleanup.abort();
        await attempt(() => cleaning);
        await attempt(() => stopUpdates?.());
        await attempt(() => restart?.close());
        for (const close of sshServers) await attempt(close);
        await attempt(() => proactive.close());
        await attempt(() => partners.close());
        await attempt(() => completedTurns.close());
        await attempt(() => usage.close());
        await attempt(() => nativeRelay.close());
        await attempt(() => environments.close(mode));
      } finally {
        await attempt(() => externals.close());
        await attempt(() => router.close());
        await attempt(() => connectorRuntime?.close());
        await attempt(() => embedded?.close());
        await attempt(() => proactiveStore.close());
        await attempt(() => appsStore.close());
        await attempt(() => businessStore.close());
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "mau_shutdown_failed");
    } };
}

function assertThreadText(text: string) {
  if (/^\/(?:new|clear|thread)(?:\s|$)/i.test(text.trim())) throw new RouterError("thread_command_not_allowed", 422);
}
