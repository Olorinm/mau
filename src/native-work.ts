import { toolSchema, invalidInput } from "./tool-schema.js";
import { miniAppTool, type MiniApps } from "./mini-apps.js";
import { toolFailure } from "./tool-output.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { PartnerTools } from "./business-tools.js";
import { scheduledTool, type RunAdmission } from "./run-admission.js";
import { PartnerContext, MemoryError, memoryInput, memoryToolSchema } from "./partner-context.js";
import { parseSessionQuery, parseTimeBound, sessionQuery, type SessionHistory } from "./session-history.js";
import { ProactiveWork, proactiveInput, proactiveTool, type ProactiveRule, type RuleProposal } from "./proactive.js";
import { PartnerError, collaborationTools, type Partners } from "./partners.js";
import { SESSION_SEARCH_DESCRIPTION } from "./partner-text.js";

const awaitingOwner = (proposal: RuleProposal) => ({ status: "awaiting_owner_confirmation", confirmationId: proposal.id, change: proposal.kind,
  ...(proposal.ruleId ? { ruleId: proposal.ruleId } : {}), name: proposal.rule.name, expiresAt: proposal.expiresAt,
  instruction: proposal.status === "confirmed" ? "Confirmed. The change applies after the current run. Do not repeat."
    : "Ask the owner to answer the confirmation card in private chat. No change takes effect until confirmed. Do not retry or resume." });
const required = (value: string | undefined, name: string) => { if (!value) throw new Error(`${name}_required`); return value; };

export class NativePartnerTools implements PartnerTools {
  readonly definitions;
  constructor(private readonly owner: string, private readonly agentId: string, private readonly partners: Partners,
    private readonly facts: PartnerContext, private readonly proactive: ProactiveWork, private readonly enabled: boolean,
    private readonly options: { permissionMode?: () => string; miniApps?: MiniApps; history?: Pick<SessionHistory, "read" | "places" | "mentions"> & Partial<Pick<SessionHistory, "inventory">> } = {}) {
    this.definitions = enabled ? [
      ...collaborationTools,
      { name: "memory", description: "Edit your private MEMORY.md (4000 characters). Replace stale entries and remove obsolete ones. Read for current contents. Other sessions receive changes on their next turn.", inputSchema: memoryToolSchema, timeoutMs: 10_000 },
      { name: "session_search", description: SESSION_SEARCH_DESCRIPTION, inputSchema: toolSchema(sessionQuery), timeoutMs: 10_000 },
      proactiveTool, ...(options.miniApps ? [miniAppTool] : []),
    ] : [];
  }
  private mine(admission: RunAdmission) { return this.enabled && admission.owner === this.owner && admission.agentId === this.agentId; }
  context(admission: RunAdmission, _input = "", sessionKey?: string) {
    if (!this.mine(admission) || !sessionKey) return undefined;
    if (admission.kind === "schedule") return this.facts.existingSnapshot(this.owner, this.agentId, sessionKey);
    return this.facts.snapshotAsync(this.owner, this.agentId, sessionKey).then(snapshot => snapshot.usage.used ? snapshot : undefined);
  }
  async liveMemory(admission: RunAdmission, sessionKey: string) {
    if (!this.mine(admission) || admission.kind === "schedule") return;
    const frozen = await this.facts.snapshotAsync(this.owner, this.agentId, sessionKey);
    const { revision, text } = await this.facts.liveContextAsync(this.owner, this.agentId);
    return { frozen: frozen.revision, revision, text };
  }
  scheduleId(admission: RunAdmission) { return admission.kind === "schedule" ? this.partners.scheduleId(admission) : undefined; }
  sourceCall(admission: RunAdmission, key: string, result?: unknown, source?: string) {
    const id = this.scheduleId(admission);
    if (id) this.proactive.sourceCall(id, key, result, source);
  }
  scheduledContext(admission: RunAdmission) {
    if (!this.mine(admission) || admission.kind !== "schedule") return undefined;
    return this.facts.scheduledContextAsync(this.owner, this.agentId);
  }
  inheritMemory(source: string, target: string) {
    this.facts.inheritSnapshot(this.owner, this.agentId, source, target);
  }
  acknowledgeRoster(session: string, digest?: string) {
    this.partners.acknowledgeRoster(this.owner, this.agentId, session, digest);
  }
  inheritRoster(source: string, target: string) {
    this.partners.inheritRoster(this.owner, this.agentId, source, target);
  }
  async turnContext(admission: RunAdmission, sessionId: string, tools: string[]) {
    if (!this.mine(admission) || !scheduledTool(admission, "partners")) return {};
    return this.partners.turnContext(admission, tools.includes("partners"), sessionId, tools.includes("session_search"));
  }
  authority(admission: RunAdmission) { return this.mine(admission) ? this.partners.authority(admission) : undefined; }
  async finish(admission: RunAdmission, completed: boolean) {
    if (this.mine(admission)) await this.partners.finishThread(admission, completed);
  }
  observe(run: { id: string; status: string }) { if (this.enabled) this.partners.observe(this.agentId, run); }
  async execute(name: string, raw: unknown, admission: RunAdmission, callId: string, _runId?: string): Promise<unknown> {
    if (!this.mine(admission) || !scheduledTool(admission, name)) throw new Error("partner_tool_not_authorized");
    if (name === "apps") {
      if (admission.kind !== "owner" || !this.options.miniApps) throw new Error("partner_tool_not_authorized");
      try { return await this.options.miniApps.execute(this.owner, this.agentId, raw); }
      catch (error) { return toolFailure(name, error); }
    }
    if (name === "threads") return this.partners.executeThread(admission, raw);
    if (name === "partners") {
      return this.partners.execute(admission, raw, callId, _runId);
    }
    if (name === "memory") {
      if (admission.kind === "schedule") throw new Error("partner_tool_not_authorized");
      try {
        const input = memoryInput.parse(raw);
        if (input.action === "read") {
          const { content: _content, ...memory } = await this.facts.readAsync(this.owner, this.agentId, true);
          return memory;
        }
        return this.facts.mutate(this.owner, this.agentId, input, { origin: admission.kind,
          source: this.partners.memorySource(admission) });
      } catch (error) {
        if (error instanceof MemoryError) {
          let live: unknown;
          if (["memory_no_match", "memory_ambiguous_match", "memory_capacity_exceeded"].includes(error.message)) try { live = (await this.facts.readAsync(this.owner, this.agentId, true)).entries; } catch { /* Preserve the original fail-closed error. */ }
          return { isError: true, error: error.message, ...error.details, ...(live ? { entries: live } : {}) };
        }
        if (error instanceof z.ZodError) return invalidInput("memory_invalid_input", error);
        throw error;
      }
    }
    if (name === "session_search") {
      if (this.partners.inDiscussion(admission)) return { isError: true, error: "discussion_history_isolated",
        instruction: "Use only this discussion's supplied material. No session history is available." };
      const history = this.options.history;
      if (!history) throw new Error("session_search_unavailable");
      let input: ReturnType<typeof parseSessionQuery>;
      try { input = parseSessionQuery(raw); }
      catch (error) { if (error instanceof z.ZodError) return invalidInput("session_search_invalid_input", error); throw error; }
      const { action, query, sessionId } = input;
      // Another partner of the same owner, when the call names one or reads one of its sessions. In what comes back,
      // "you" is then that partner.
      let other: { agentId: string; name: string } | undefined;
      if (!input.legacy) {
        try { other = await this.partners.reads(admission, { partner: input.partner, sessionId }); }
        catch (error) { if (error instanceof PartnerError) return { isError: true, error: error.message, ...error.details }; throw error; }
      }
      if (action === "list") {
        if (admission.kind === "schedule" && history.inventory) {
          const page = history.inventory(this.owner, input.partner ? other?.agentId ?? this.agentId : undefined, input.offset ?? 0, input.limit ?? 20);
          const names = new Map(this.partners.summary(this.owner, false).map(p => [p.id, p.name]));
          return { ...page, sessions: page.sessions.map(({ agentId, ...session }) => ({ ...session, partner: names.get(agentId) })) };
        }
        try { return await this.partners.listSessions(admission, other?.name, input.offset ?? 0, input.limit); }
        catch (error) { if (error instanceof PartnerError) return { isError: true, error: error.message, ...error.details }; throw error; }
      }
      const agentId = other?.agentId ?? this.agentId, of = other ? { partner: other.name, note: `These are the sessions of "${other.name}": where a text is by "you", that partner said it.` } : {};
      if (input.grouped && query) {
        const found = history.mentions(this.owner, agentId, { ...input, query });
        const known = await this.partners.contexts(this.owner, agentId, found.sessions.map(session => session.id));
        return { ...found, sessions: found.sessions.map(session => ({ ...session, ...known.get(session.id) })) };
      }
      if (action === "read") {
        if (input.textOffset !== undefined && (!input.fromTurn || input.fromTurn !== input.toTurn || input.concise))
          return { isError: true, error: "session_search_invalid_input", instruction: "Continue one full turn with fromTurn=toTurn, part and textOffset." };
        if (!sessionId) return { isError: true, error: "session_search_invalid_input", instruction: "action=read requires sessionId." };
        const known = await this.partners.contexts(this.owner, agentId, [sessionId]);
        const session = { id: sessionId, ...known.get(sessionId) };
        const read = history.read(this.owner, agentId, { ...input, sessionId });
        return read.showing.of || "parent" in session ? { ...of, session, ...read } : { isError: true, error: "session_not_found", instruction: "Nothing was said in a session with that id. Call session_search with action=list to see available sessions." };
      }
      if (!query) return { isError: true, error: "session_search_invalid_input", instruction: "action=search requires query." };
      const start = input.start !== undefined ? parseTimeBound(input.start, false) : undefined;
      const end = input.end !== undefined ? parseTimeBound(input.end, true) : undefined;
      if ((input.start !== undefined && !start) || (input.end !== undefined && !end))
        return { isError: true, error: "session_search_invalid_input", instruction: "start and end must be valid ISO 8601 dates or timestamps." };
      const found = history.places(this.owner, agentId, { query, sessionId, start, end, limit: input.limit, offset: input.offset });
      const known = await this.partners.contexts(this.owner, agentId, found.places.map(place => place.session));
      return { ...of, ...found, places: found.places.map(place => ({ ...place, ...(known.get(place.session)?.title ? { title: known.get(place.session)!.title } : {}),
        ...(known.get(place.session)?.archived && { archived: true }), ...(known.get(place.session)?.hidden && { hidden: true }) })) };
    }
    if (name !== "proactive_work") throw new Error("partner_tool_unknown");
    if (admission.kind === "schedule" && !z.object({ action: z.literal("quiet") }).strict().safeParse(raw).success)
      throw new Error("partner_tool_not_authorized");
    const input = proactiveInput.parse(raw);
    if (input.action === "quiet") {
      const id = this.scheduleId(admission);
      if (!id || Object.keys(input).length !== 1) throw new Error("scheduled_run_required");
      return this.proactive.quiet(admission, id);
    }
    if (admission.kind === "schedule") throw new Error("partner_tool_not_authorized");
    if (admission.kind !== "owner" && !["list", "get", "runs"].includes(input.action)) throw new Error("proactive_owner_admission_required");
    if (input.action === "list") {
      const waiting = this.proactive.proposals(this.owner, this.agentId).map(awaitingOwner);
      return { rules: this.proactive.list(this.owner).filter(r => r.agentId === this.agentId).map(({ id, name, status, version, schedule, timeZone, nextAt }) => ({ id, name, status, version, schedule, timeZone, nextAt })), ...(waiting.length ? { awaitingOwnerConfirmation: waiting } : {}) };
    }
    const mode = this.options.permissionMode?.(), automatic = mode === "auto" || mode === "bypass";
    const proposed = (result: ProactiveRule | RuleProposal) => "kind" in result ? awaitingOwner(result) : result;
    if (input.action === "create") {
      if (!input.rule) throw new Error("rule_required");
      if (!input.rule.schedule) return { status: "time_required",
        instruction: "Ask for the missing timing once with the native question card. Create after the owner answers." };
      const targetSessionId = await this.partners.ownerTarget(admission);
      const session = input.rule.session ?? (targetSessionId.startsWith("ps-")
        ? { type: "conversation", sessionId: targetSessionId, idleOnly: true } : undefined);
      return proposed(await this.proactive.propose(this.owner, this.agentId, { ...input.rule, targetSessionId, session }, undefined, undefined, automatic));
    }
    const id = required(input.ruleId, "rule_id"), rule = this.proactive.rule(this.owner, id);
    if (rule.agentId !== this.agentId) throw new Error("partner_tool_not_authorized");
    if (input.action === "get") return rule;
    if (input.action === "update") {
      if (!input.rule || !input.expectedVersion) throw new Error("rule_and_version_required");
      // Zod applies nested defaults even for optional fields. Pass only explicitly supplied keys.
      const patch = Object.fromEntries(Object.entries(input.rule).filter(([key]) =>
        key !== "status" && Object.hasOwn((raw as { rule: object }).rule, key)));
      if (patch.targetSessionId === "here") patch.targetSessionId = rule.targetSessionId;
      return proposed(await this.proactive.propose(this.owner, this.agentId, patch, id, input.expectedVersion, automatic));
    }
    if (input.action === "runs") {
      const offset = input.offset ?? 0, limit = input.limit ?? 10;
      const rows = this.proactive.runs(this.owner, id, limit + 1, offset);
      return { runs: rows.slice(0, limit).map(({ id, rule, scheduledAt, status, result, error }) => ({
        id, version: rule.version, scheduledAt, status, summary: result?.summary.slice(0, 200), error,
      })), ...(rows.length > limit && { nextOffset: offset + limit }) };
    }
    if (input.action === "run") return this.proactive.runNow(this.owner, id,
      `mau-tool-${createHash("sha256").update(JSON.stringify([this.owner, this.agentId, admission.reference, callId])).digest("hex")}`);
    return input.action === "pause" ? this.proactive.state(this.owner, id, "paused") : automatic ? this.proactive.state(this.owner, id, "active") : proposed(await this.proactive.proposeResume(this.owner, id));
  }
}
