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
  instruction: proposal.status === "confirmed" ? "The owner confirmed. The rule is saved, enabled, as soon as its run in flight ends. Do not repeat the call."
    : `Nothing is saved or changed yet${proposal.kind === "create" ? "" : ": the rule keeps its saved version and state"}. The owner was shown a confirmation card in their private conversation with you, with the schedule, the full instruction, the connections and the destination. The rule is saved, enabled, only when the owner confirms that card. Do not repeat this call, do not call resume and do not ask for confirmation in chat; tell the owner to answer the card.` });
const required = (value: string | undefined, name: string) => { if (!value) throw new Error(`${name}_required`); return value; };

/** Interpret flat calls only when this run's frozen schema actually advertised the action. */
function legacyOperation(raw: unknown, sessionTools?: () => PartnerTools["definitions"]) {
  if (!sessionTools || !raw || typeof raw !== "object" || !("action" in raw)) return;
  const { action, ...fields } = raw as Record<string, unknown>;
  if (typeof action !== "string") return;
  const catalog = sessionTools();
  const schema = catalog.find(tool => tool.name === "partners")?.inputSchema as
    { properties?: { action?: { enum?: string[] } } } | undefined;
  if (!schema?.properties?.action?.enum?.includes(action)) return;
  if (action !== "thread" && action !== "steer" && action !== "status" && action !== "rename")
    return { partners: { [action]: fields } };
  if (catalog.some(tool => tool.name === "threads")) return;
  if (action === "thread") return { threads: { open: fields } };
  const key = action === "rename" ? "title" : "session";
  if (Object.keys(fields).length === 1 && key in fields) return { threads: { [action]: fields[key] } };
}

/** Product tools compose native operations; no model argument may choose owner, Host or runtime. */
export class NativePartnerTools implements PartnerTools {
  readonly definitions;
  constructor(private readonly owner: string, private readonly agentId: string, private readonly partners: Partners,
    private readonly facts: PartnerContext, private readonly proactive: ProactiveWork, private readonly enabled: boolean,
    private readonly options: { history?: Pick<SessionHistory, "read" | "places" | "mentions"> & Partial<Pick<SessionHistory, "inventory">> } = {}) {
    this.definitions = enabled ? [
      ...collaborationTools,
      { name: "memory", description: "Edit your private MEMORY.md (4000 characters). Replace stale entries and remove obsolete ones. Read for current contents. Saved changes appear in new sessions.", inputSchema: memoryToolSchema, timeoutMs: 10_000 },
      { name: "session_search", description: SESSION_SEARCH_DESCRIPTION, inputSchema: z.toJSONSchema(sessionQuery), timeoutMs: 10_000 },
      proactiveTool,
    ] : [];
  }
  private mine(admission: RunAdmission) { return this.enabled && admission.owner === this.owner && admission.agentId === this.agentId; }
  context(admission: RunAdmission, _input = "", sessionKey?: string) {
    if (!this.mine(admission) || admission.kind === "schedule" || !sessionKey) return undefined;
    const snapshot = this.facts.snapshot(this.owner, this.agentId, sessionKey);
    return snapshot.usage.used ? snapshot : undefined;
  }
  scheduleId(admission: RunAdmission) { return admission.kind === "schedule" ? this.partners.scheduleId(admission) : undefined; }
  scheduledContext(admission: RunAdmission) {
    if (!this.mine(admission) || admission.kind !== "schedule") return undefined;
    return this.facts.scheduledContext(this.owner, this.agentId);
  }
  inheritRoster(source: string, target: string) {
    this.partners.inheritRoster(this.owner, this.agentId, source, target);
  }
  async turnContext(admission: RunAdmission, sessionId: string, tools: string[]) {
    if (!this.mine(admission) || !scheduledTool(admission, "partners")) return {};
    return this.partners.turnContext(admission, tools.includes("partners"), sessionId);
  }
  authority(admission: RunAdmission) { return this.mine(admission) ? this.partners.authority(admission) : undefined; }
  async finish(admission: RunAdmission, completed: boolean) {
    if (this.mine(admission)) await this.partners.finishThread(admission, completed);
  }
  observe(run: { id: string; status: string }) { if (this.enabled) this.partners.observe(this.agentId, run); }
  async execute(name: string, raw: unknown, admission: RunAdmission, callId: string, _runId?: string, sessionTools?: () => PartnerTools["definitions"]): Promise<unknown> {
    if (!this.mine(admission) || !scheduledTool(admission, name)) throw new Error("partner_tool_not_authorized");
    if (name === "threads") return this.partners.executeThread(admission, raw);
    if (name === "partners") {
      const legacy = admission.kind === "schedule" ? undefined : legacyOperation(raw, sessionTools);
      if (legacy?.threads) return this.partners.executeThread(admission, legacy.threads);
      return this.partners.execute(admission, legacy?.partners ?? raw, callId, _runId);
    }
    if (name === "memory") {
      if (admission.kind === "schedule") throw new Error("partner_tool_not_authorized");
      try {
        const input = memoryInput.parse(raw);
        if (input.action === "read") return this.facts.read(this.owner, this.agentId);
        return this.facts.mutate(this.owner, this.agentId, input, { origin: admission.kind,
          source: this.partners.memorySource(admission) });
      } catch (error) {
        if (error instanceof MemoryError) {
          let live: unknown; try { live = this.facts.read(this.owner, this.agentId).entries; } catch { /* Preserve the original fail-closed error. */ }
          return { isError: true, error: error.message, ...error.details, ...(live ? { entries: live } : {}) };
        }
        if (error instanceof z.ZodError) return { isError: true, error: "memory_invalid_input", issues: error.issues };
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
      catch (error) { if (error instanceof z.ZodError) return { isError: true, error: "session_search_invalid_input", issues: error.issues }; throw error; }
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
        return read.showing.of ? { ...of, session, ...read } : { isError: true, error: "session_not_found", instruction: "Nothing was said in a session with that id. Call session_search with action=list to see available sessions." };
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
    const input = proactiveInput.parse(raw);
    if (admission.kind !== "owner" && !["list", "runs"].includes(input.action)) throw new Error("proactive_owner_admission_required");
    if (input.action === "list") {
      const waiting = this.proactive.proposals(this.owner, this.agentId).map(awaitingOwner);
      return { rules: this.proactive.list(this.owner).filter(r => r.agentId === this.agentId), ...(waiting.length ? { awaitingOwnerConfirmation: waiting } : {}) };
    }
    // Existing rule edits and reactivation still use the confirmation flow.
    const proposed = (result: ProactiveRule | RuleProposal) => "kind" in result ? awaitingOwner(result) : result;
    if (input.action === "create") {
      if (!input.rule) throw new Error("rule_required");
      if (!input.rule.schedule && !input.rule.preset) return { status: "time_required",
        instruction: "Ask for the missing timing once with the native question card. Create after the owner answers." };
      const rule = { ...input.rule, mode: input.rule.mode ?? (input.rule.preset || input.rule.precheck ? "structured" : "conversational") };
      if (input.rule.status === "active") {
        const targetSessionId = await this.partners.ownerTarget(admission);
        const session = rule.session ?? (rule.mode === "conversational" && targetSessionId.startsWith("ps-")
          ? { type: "conversation", sessionId: targetSessionId, idleOnly: true } : undefined);
        return this.proactive.save(this.owner, { ...rule, agentId: this.agentId, targetSessionId, session });
      }
      if (rule.targetSessionId === "here") rule.targetSessionId = await this.partners.ownerTarget(admission);
      return proposed(await this.proactive.propose(this.owner, this.agentId, rule));
    }
    const id = required(input.ruleId, "rule_id"), rule = this.proactive.rule(this.owner, id);
    if (rule.agentId !== this.agentId) throw new Error("partner_tool_not_authorized");
    if (input.action === "update") {
      if (!input.rule || !input.expectedVersion) throw new Error("rule_and_version_required");
      return proposed(await this.proactive.propose(this.owner, this.agentId, {
        ...input.rule, targetSessionId: input.rule.targetSessionId === "here" ? rule.targetSessionId : input.rule.targetSessionId,
      }, id, input.expectedVersion));
    }
    if (input.action === "runs") return { runs: this.proactive.runs(this.owner, id) };
    if (input.action === "run") return this.proactive.runNow(this.owner, id,
      `mau-tool-${createHash("sha256").update(JSON.stringify([this.owner, this.agentId, admission.reference, callId])).digest("hex")}`);
    return input.action === "pause" ? this.proactive.state(this.owner, id, "paused") : proposed(await this.proactive.proposeResume(this.owner, id));
  }
}
