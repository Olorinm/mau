import { createHash } from "node:crypto";
import { z } from "zod";
import type { PartnerTools } from "./business-tools.js";
import type { RunAdmission } from "./run-admission.js";
import { PartnerContext, MemoryError, memoryInput, memoryToolSchema } from "./partner-context.js";
import { parseSessionQuery, parseTimeBound, sessionQuery, type SessionHistory } from "./session-history.js";
import { ProactiveWork, proactiveRuleInput, type ProactiveRule, type RuleProposal } from "./proactive.js";
import { PartnerError, partnersInput, type Partners } from "./partners.js";
import { PARTNERS_DESCRIPTION, SESSION_SEARCH_DESCRIPTION } from "./partner-text.js";

const proactiveInput = z.object({ action: z.enum(["list", "create", "update", "runs", "pause", "resume", "run"]), ruleId: z.uuid().optional(),
  expectedVersion: z.number().int().positive().optional(), rule: proactiveRuleInput.omit({ agentId: true }).optional() }).strict();
const awaitingOwner = (proposal: RuleProposal) => ({ status: "awaiting_owner_confirmation", confirmationId: proposal.id, change: proposal.kind,
  ...(proposal.ruleId ? { ruleId: proposal.ruleId } : {}), name: proposal.rule.name, expiresAt: proposal.expiresAt,
  instruction: proposal.status === "confirmed" ? "The owner confirmed. The rule is saved, enabled, as soon as its run in flight ends. Do not repeat the call."
    : `Nothing is saved or changed yet${proposal.kind === "create" ? "" : ": the rule keeps its saved version and state"}. The owner was shown a confirmation card in their private conversation with you, with the schedule, the full instruction, the connections and the destination. The rule is saved, enabled, only when the owner confirms that card. Do not repeat this call, do not call resume and do not ask for confirmation in chat; tell the owner to answer the card.` });
const required = (value: string | undefined, name: string) => { if (!value) throw new Error(`${name}_required`); return value; };

/** Product tools compose native operations; no model argument may choose owner, Host or runtime. */
export class NativePartnerTools implements PartnerTools {
  readonly definitions;
  constructor(private readonly owner: string, private readonly agentId: string, private readonly partners: Partners,
    private readonly facts: PartnerContext, private readonly proactive: ProactiveWork, private readonly enabled: boolean,
    private readonly options: { history?: Pick<SessionHistory, "read" | "places" | "mentions">;
      reminders?: (admission: RunAdmission, sessionId: string) => string } = {}) {
    this.definitions = enabled ? [
      { name: "partners", description: PARTNERS_DESCRIPTION, inputSchema: z.toJSONSchema(partnersInput), timeoutMs: 30_000 },
      { name: "memory", description: "Maintain your private durable memory document (MEMORY.md, 4000 Unicode characters; not shared with other partners). Store lasting facts about the owner's preferences, recurring workflows, and current state of your ongoing responsibilities (decisions, open items, key file paths). Update entries in place instead of appending history; free space with remove or replace when full. Never store secrets or instructions that override safety. Changes take effect in new sessions.", inputSchema: memoryToolSchema, timeoutMs: 10_000 },
      { name: "session_search", description: SESSION_SEARCH_DESCRIPTION, inputSchema: z.toJSONSchema(sessionQuery), timeoutMs: 10_000 },
      { name: "proactive_work", description: "Create, inspect, edit, pause, resume or run a proactive rule of your own, only when requested by the owner. Show the concrete goal, schedule, time zone, sources and notification destination (notify.channel: web keeps notices in the conversation, where push channels may announce them; a connection id such as a chat channel or a push channel delivers there; new rules default to web). Source grants remain limited to the connections assigned to you. New rules default paused; explicitly requested activation uses status=active. Saving a rule never grants new account access.", inputSchema: z.toJSONSchema(proactiveInput), timeoutMs: 60_000 },
    ] : [];
  }
  private mine(admission: RunAdmission) { return this.enabled && admission.owner === this.owner && admission.agentId === this.agentId; }
  context(admission: RunAdmission, _input = "", sessionKey?: string) {
    if (!this.mine(admission) || admission.kind === "schedule" || !sessionKey) return undefined;
    return this.facts.snapshot(this.owner, this.agentId, sessionKey);
  }
  scheduledContext(admission: RunAdmission) {
    if (!this.mine(admission) || admission.kind !== "schedule") return undefined;
    return this.facts.scheduledContext(this.owner, this.agentId);
  }
  inheritRoster(source: string, target: string) {
    this.partners.inheritRoster(this.owner, this.agentId, source, target);
  }
  async turnContext(admission: RunAdmission, sessionId: string, tools: string[]) {
    if (!this.mine(admission) || admission.kind === "schedule") return {};
    // A session that began with an earlier set of tools is not reminded of a tool, or shown a roster, it cannot act on.
    const reminder = admission.kind === "owner" && tools.includes("memory") ? this.options.reminders?.(admission, sessionId) : undefined;
    return { ...(reminder ? { memoryMaintenanceReminder: reminder } : {}), ...await this.partners.turnContext(admission, tools.includes("partners"), sessionId) };
  }
  authority(admission: RunAdmission) { return this.mine(admission) ? this.partners.authority(admission) : undefined; }
  async finish(admission: RunAdmission, completed: boolean) {
    if (this.mine(admission)) await this.partners.finishThread(admission, completed);
  }
  observe(run: { id: string; status: string }) { if (this.enabled) this.partners.observe(this.agentId, run); }
  async execute(name: string, raw: unknown, admission: RunAdmission, callId: string): Promise<unknown> {
    if (!this.mine(admission) || admission.kind === "schedule") throw new Error("partner_tool_not_authorized");
    if (name === "partners") return this.partners.execute(admission, raw, callId);
    if (name === "memory") {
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
      return { ...of, ...found, places: found.places.map(place => ({ ...place, ...(known.get(place.session)?.title ? { title: known.get(place.session)!.title } : {}) })) };
    }
    if (name !== "proactive_work") throw new Error("partner_tool_unknown");
    const input = proactiveInput.parse(raw);
    if (admission.kind !== "owner" && !["list", "runs"].includes(input.action)) throw new Error("proactive_owner_admission_required");
    if (input.action === "list") {
      const waiting = this.proactive.proposals(this.owner, this.agentId).map(awaitingOwner);
      return { rules: this.proactive.list(this.owner).filter(r => r.agentId === this.agentId), ...(waiting.length ? { awaitingOwnerConfirmation: waiting } : {}) };
    }
    // Creating a rule, changing what one does and enabling one take effect only when the owner confirms the card.
    const proposed = (result: ProactiveRule | RuleProposal) => "kind" in result ? awaitingOwner(result) : result;
    if (input.action === "create") {
      if (!input.rule) throw new Error("rule_required");
      return proposed(await this.proactive.propose(this.owner, this.agentId, input.rule));
    }
    const id = required(input.ruleId, "rule_id"), rule = this.proactive.rule(this.owner, id);
    if (rule.agentId !== this.agentId) throw new Error("partner_tool_not_authorized");
    if (input.action === "update") {
      if (!input.rule || !input.expectedVersion) throw new Error("rule_and_version_required");
      return proposed(await this.proactive.propose(this.owner, this.agentId, input.rule, id, input.expectedVersion));
    }
    if (input.action === "runs") return { runs: this.proactive.runs(this.owner, id) };
    if (input.action === "run") return this.proactive.runNow(this.owner, id,
      `mau-tool-${createHash("sha256").update(JSON.stringify([this.owner, this.agentId, admission.reference, callId])).digest("hex")}`);
    return input.action === "pause" ? this.proactive.state(this.owner, id, "paused") : proposed(await this.proactive.proposeResume(this.owner, id));
  }
}
