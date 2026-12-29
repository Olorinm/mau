import { WakeLoop } from "./wake.js";
import type { WorkSessions } from "@agent-router/server";
import { z } from "zod";
import { DurableStore } from "./store.js";

export interface NativeRelayPartner { agentId: string; owner: string; operationId: string; runtimeId: string }
/** Read access to one partner's Host. Implementations must not extend the environment idle window. */
export interface NativeRelayHost {
  nativeEvents(runtimeId: string, after?: number, limit?: number, epoch?: string): Promise<unknown>;
  nativeSessions(input: { runtimeId: string; action: "bindings" }): Promise<unknown>;
  events(runId: string, after: number, limit?: number): Promise<{ events: Array<{ event: Record<string, unknown> }>; cursor: number; hasMore: boolean }>;
}
interface NativeRelayPort {
  beforePoll?(): Promise<void> | undefined;
  erased?(owner: string, agent: string, session: string): boolean;
  partners(agentId?: string): NativeRelayPartner[];
  host(partner: NativeRelayPartner): NativeRelayHost;
  sessions(owner: string, agentId: string): Promise<WorkSessions>;
  /** Public Router session for a Host session, known after its first completed owner turn. */
  publicSession(owner: string, agentId: string, hostSessionId: string): string | undefined;
  touch(agentId: string): void;
  onIdle?(agentId: string): void;
  record?(owner: string, agentId: string, sessionId: string, source: string, text: string): void;
}
interface NativeRelayOptions { intervalMs?: number; clock?: () => number }

const page = z.object({
  epoch: z.string(), cursor: z.number().int().nonnegative(), hasMore: z.boolean(), historyTruncated: z.boolean().optional(),
  events: z.array(z.object({ sequence: z.number().int(), event: z.record(z.string(), z.unknown()) }).passthrough()),
}).passthrough();
const turnSchema = z.object({ id: z.string().min(1), status: z.string().optional(),
  items: z.array(z.record(z.string(), z.unknown())).default([]) }).passthrough();
// A late alias gets a day to arrive. Scheduled sessions may never acquire one.
const pendingTTL = 24 * 60 * 60_000, pendingLimit = 256;
interface Pending extends NativeRelayPartner { queuedAt?: number; epoch: string; sequence: number; hostSession?: string; threadId?: string }
interface Turn { operationId?: string; agentId: string; owner: string; sessionId: string; threadId: string; turnId: string; text: string;
  status: "queued" | "delivered" | "managed" | "empty" | "failed"; attempts: number }
interface Live { caughtUp: boolean; threads: Map<string, { sessionId: string | null; unresolved?: string; unbound?: boolean; checkedAt: number }>; active: Set<string>; }

/**
 * Delivers Codex turns that Router did not start (a root woken by its subagent's result) to the
 * owner's private conversation, and keeps the environment awake while native threads still run.
 */
export class NativeRelay {
  private readonly loop = new WakeLoop(sweep => this.run(sweep));
  private closed = false;
  private readonly live = new Map<string, Live>();
  private readonly clock: () => number;
  private nextPrune = 0;
  /** Unknown or partially replayed activity is unsafe for an idle upgrade. */
  threadsIdle(agentId: string) {
    const live = this.live.get(agentId);
    return live ? live.caughtUp && !live.active.size : !this.port.partners(agentId).some(p => p.agentId === agentId);
  }
  constructor(private readonly store: DurableStore, private readonly port: NativeRelayPort, private readonly options: NativeRelayOptions = {}) {
    this.clock = options.clock ?? Date.now;
  }
  start(intervalMs = this.options.intervalMs ?? 2000) { this.loop.start(intervalMs); }
  private readonly changed = new Set<string>();
  wake(agentId: string) { this.changed.add(agentId); this.loop.wake(); }
  tick() { return this.loop.tick(); }
  async close() { this.closed = true; await this.loop.close(); }
  private readonly aliases = new Set<string>();
  aliasChanged(agentId: string) {
    this.aliases.add(agentId);
    this.wake(agentId);
  }
  private async run(sweep: boolean) {
    // Take hints before any await. Changes arriving while polling belong to the next pass.
    const targets = sweep ? undefined : new Set(this.changed);
    this.changed.clear();
    if (sweep && this.clock() >= this.nextPrune) {
      this.store.transaction(() => this.prunePending());
      this.nextPrune = this.clock() + 60 * 60_000;
    }
    await this.port.beforePoll?.();
    const partners = targets
      ? [...targets].flatMap(id => this.port.partners(id).filter(p => p.agentId === id))
      : this.port.partners();
    for (const partner of partners) {
      if (this.closed) return;
      // Sleeping or unreachable environments are retried next tick; stale activity never keeps them awake.
      const changed = this.aliases.delete(partner.agentId);
      if (changed) this.live.get(partner.agentId)?.threads.clear();
      try { await this.poll(partner, sweep || changed); } catch { this.live.delete(partner.agentId); }
      this.keepAlive(partner.agentId);
    }
    for (const id of targets ?? this.live.keys()) if (!partners.some(e => e.agentId === id)) this.live.delete(id);
    await this.drain(targets);
  }
  private state(agentId: string) {
    let live = this.live.get(agentId);
    if (!live) { live = { caughtUp: false, threads: new Map(), active: new Set() }; this.live.set(agentId, live); }
    return live;
  }
  private async poll(partner: NativeRelayPartner, retry: boolean) {
    const host = this.port.host(partner), key = partner.agentId;
    const previous = this.live.get(key);
    const wasActive = !!previous?.active.size;
    if (previous) previous.caughtUp = false;
    let saved = this.store.get<{ epoch: string; cursor: number; active?: string[] }>("native_relay_cursors", key);
    let current: z.infer<typeof page>;
    try { current = page.parse(await host.nativeEvents(partner.runtimeId, saved?.cursor ?? 0, 200, saved?.epoch)); }
    catch (error) {
      // Codex profiles without nativeAccess expose no background stream. Router work and
      // Host health still gate their upgrades. A transport failure remains unknown.
      if (error instanceof Error && error.message === "native_access_not_enabled") {
        this.state(key).caughtUp = true;
        return;
      }
      // A restarted Host has a new log; never replay it. Begin again from its current end.
      if (/native_event_epoch_changed|invalid_native_event_cursor/.test(String(error instanceof Error ? error.message : error))) {
        this.store.delete("native_relay_cursors", key); this.live.delete(key);
      }
      throw error;
    }
    const replaying = !saved || saved.epoch !== current.epoch || Boolean(current.historyTruncated);
    if (replaying) this.live.delete(key);
    const live = this.state(key);
    if (!previous && !replaying && saved?.active) live.active = new Set(saved.active);
    if (retry) await this.retryPending(partner, current.epoch);
    for (let pages = 0; ; pages++) {
      const pending: Pending[] = [];
      for (const { event, sequence } of current.events) {
        const unresolved = await this.observe(partner, event, replaying);
        if (unresolved) pending.push({ ...partner, queuedAt: this.clock(), epoch: current.epoch, sequence, ...unresolved });
      }
      const advanced = current.cursor !== saved?.cursor || current.epoch !== saved?.epoch;
      if (advanced || pending.length) this.store.transaction(() => {
        for (const entry of pending) this.store.insert("native_relay_pending", JSON.stringify([key, entry.operationId, entry.epoch, entry.sequence]), entry);
        if (pending.length) this.prunePending();
        if (advanced) this.store.set("native_relay_cursors", key, { epoch: current.epoch, cursor: current.cursor,
          ...(live.active.size && { active: [...live.active] }) });
      });
      saved = { epoch: current.epoch, cursor: current.cursor };
      if (!current.hasMore || pages >= 20 || this.closed) break;
      current = page.parse(await host.nativeEvents(partner.runtimeId, current.cursor, 200, current.epoch));
    }
    live.caughtUp = !current.hasMore;
    if (wasActive && live.caughtUp && !live.active.size) this.port.onIdle?.(key);
  }
  private prunePending() {
    const now = this.clock(), counts = new Map<string, number>();
    // DurableStore returns insertion order. Bound each partner independently, even if its Host is offline.
    for (const { id, value } of this.store.entries<Pending>("native_relay_pending").reverse()) {
      const count = counts.get(value.agentId) ?? 0;
      if (count >= pendingLimit || (value.queuedAt ?? now) <= now - pendingTTL) {
        this.store.delete("native_relay_pending", id);
        continue;
      }
      counts.set(value.agentId, count + 1);
      if (value.queuedAt === undefined) this.store.set("native_relay_pending", id, { ...value, queuedAt: now });
    }
  }
  /** Before ownership is known keep only the log position. Never persist another partner's text. */
  private async retryPending(partner: NativeRelayPartner, epoch: string) {
    const { owner, agentId, operationId, runtimeId } = partner;
    for (const { id, value } of this.store.entries<Pending>("native_relay_pending")) {
      if (value.agentId !== agentId) continue;
      const { hostSession, threadId } = value;
      if ((value.queuedAt ?? Infinity) <= this.clock() - pendingTTL || value.owner !== owner || value.operationId !== operationId || value.runtimeId !== runtimeId || value.epoch !== epoch
          || hostSession && !this.unclaimed(partner, hostSession)) {
        this.store.delete("native_relay_pending", id);
        continue;
      }
      if (hostSession && !this.port.publicSession(owner, agentId, hostSession)) continue;
      // A stale or unavailable position must not hold up newer events in this log.
      try {
        if (threadId) this.state(agentId).threads.delete(threadId);
        const one = page.parse(await this.port.host(partner).nativeEvents(runtimeId, value.sequence - 1, 1, epoch));
        const entry = one.events[0];
        if (one.epoch === epoch && entry?.sequence === value.sequence) {
          const unresolved = await this.observe(partner, entry.event, false);
          if (unresolved) {
            this.store.set("native_relay_pending", id, { ...value, ...unresolved });
            continue;
          }
        }
        this.store.delete("native_relay_pending", id);
      } catch { /* Retry this position independently on the next sweep. */ }
    }
  }
  private unclaimed(partner: NativeRelayPartner, session: string) {
    return !this.port.erased?.(partner.owner, partner.agentId, session) && !this.port.partners().some(other =>
      other.agentId !== partner.agentId && other.operationId === partner.operationId && other.runtimeId === partner.runtimeId &&
      this.port.publicSession(other.owner, other.agentId, session));
  }
  private async observe(partner: NativeRelayPartner, event: Record<string, unknown>, replaying: boolean) {
    if (event.type === "session.notification") {
      if (event.method !== "chat" || typeof event.sessionId !== "string" || typeof event.threadId !== "string") return;
      const final = z.object({ state: z.literal("final"), runId: z.string().min(1),
        message: z.object({ text: z.string().optional(), content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())]).optional() }) }).safeParse(event.params);
      if (!final.success) return;
      const sessionId = this.port.publicSession(partner.owner, partner.agentId, event.sessionId);
      if (!sessionId) return this.unclaimed(partner, event.sessionId) ? { hostSession: event.sessionId } : undefined;
      const work = await this.port.sessions(partner.owner, partner.agentId);
      try { work.validateTarget(sessionId); } catch { return; }
      const { content, text } = final.data.message;
      const answer = text ?? (typeof content === "string" ? content : content?.filter(item => item.type === "text").map(item => item.text ?? "").join(""));
      if (!answer?.trim()) return;
      const id = JSON.stringify([partner.agentId, partner.operationId, event.threadId, final.data.runId]);
      this.store.insert("native_relay_turns", id, { operationId: partner.operationId, agentId: partner.agentId, owner: partner.owner, sessionId, threadId: event.threadId,
        turnId: final.data.runId, text: answer, status: "queued", attempts: 0 } satisfies Turn);
      return;
    }
    if (event.type !== "notification") return;
    const params = z.record(z.string(), z.unknown()).catch({}).parse(event.params), live = this.state(partner.agentId);
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    if (event.method === "thread/status/changed") {
      const status = z.object({ type: z.string() }).passthrough().safeParse(params.status);
      if (status.success && status.data.type === "active") live.active.add(threadId); else live.active.delete(threadId);
      return;
    }
    // Events from before this relay saw the log only rebuild activity; they are never delivered late.
    if (event.method !== "turn/completed" || replaying) return;
    const turn = turnSchema.safeParse(params.turn);
    if (!turn.success || this.store.get("native_relay_turns", turn.data.id)) return;
    const binding = await this.ownerSession(partner, threadId);
    if (!binding?.sessionId) {
      if (binding?.unresolved) return { hostSession: binding.unresolved, threadId };
      // During submission the Host may not yet have published even the native binding.
      if (binding?.unbound && (await this.port.sessions(partner.owner, partner.agentId)).hasActiveRuns?.()) return { threadId };
      return;
    }
    const { sessionId } = binding;
    const answer = [...turn.data.items].reverse().find(item => item.type === "agentMessage" && (item.phase === "final_answer" || item.phase === undefined));
    const text = typeof answer?.text === "string" ? answer.text.trim() : "";
    this.store.set("native_relay_turns", turn.data.id, { operationId: partner.operationId, agentId: partner.agentId, owner: partner.owner, sessionId, threadId,
      turnId: turn.data.id, text, status: turn.data.status && turn.data.status !== "completed" ? "empty" : "queued", attempts: 0 } satisfies Turn);
  }
  /** Only the native thread of an owner private conversation qualifies; child and delegated threads do not. */
  private async ownerSession(partner: NativeRelayPartner, threadId: string) {
    const live = this.state(partner.agentId), known = live.threads.get(threadId);
    if (known && (known.sessionId || this.clock() - known.checkedAt < 60_000)) return known;
    const response = z.object({ bindings: z.array(z.object({ sessionId: z.string(), nativeSessionId: z.string() }).passthrough()).default([]) })
      .passthrough().parse(await this.port.host(partner).nativeSessions({ runtimeId: partner.runtimeId, action: "bindings" }));
    const work = await this.port.sessions(partner.owner, partner.agentId), checkedAt = this.clock();
    for (const binding of response.bindings) {
      const sessionId = this.port.publicSession(partner.owner, partner.agentId, binding.sessionId);
      let owner = false;
      if (sessionId) try { work.validateTarget(sessionId); owner = true; } catch { /* Not an owner conversation. */ }
      live.threads.set(binding.nativeSessionId, { sessionId: owner ? sessionId! : null, checkedAt,
        ...(!sessionId && this.unclaimed(partner, binding.sessionId) && { unresolved: binding.sessionId }) });
    }
    if (!live.threads.has(threadId)) live.threads.set(threadId, { sessionId: null, unbound: true, checkedAt });
    return live.threads.get(threadId);
  }
  private valid(turn: Turn) {
    return !this.closed && !this.port.erased?.(turn.owner, turn.agentId, turn.sessionId) &&
      this.port.partners(turn.agentId).some(e => e.agentId === turn.agentId && e.owner === turn.owner && (!turn.operationId || e.operationId === turn.operationId));
  }
  private async drain(targets?: Set<string>) {
    for (const { id, value: turn } of this.store.entriesByStatus<Turn>("native_relay_turns", ["queued"])) {
      if (this.closed) return;
      if (targets && (!targets.has(turn.agentId) || turn.attempts)) continue;
      try {
        if (!turn.text) { this.store.set("native_relay_turns", id, { ...turn, status: "empty" }); continue; }
        const partner = this.port.partners(turn.agentId).find(e => e.agentId === turn.agentId);
        if (!partner) continue;
        if (partner.owner !== turn.owner || (turn.operationId && turn.operationId !== partner.operationId)
            || this.port.erased?.(turn.owner, turn.agentId, turn.sessionId)) {
          this.store.delete("native_relay_turns", id);
          continue;
        }
        const work = await this.port.sessions(turn.owner, turn.agentId);
        const managed = await this.managed(partner, work, turn);
        if (managed === undefined) continue;
        if (!this.valid(turn)) continue;
        work.validateTarget(turn.sessionId);
        if (managed) { this.store.set("native_relay_turns", id, { ...turn, status: "managed" }); continue; }
        work.deliver({ eventId: `wake-${turn.turnId}`, targetSessionId: turn.sessionId, text: turn.text });
        this.port.record?.(turn.owner, turn.agentId, turn.sessionId, `${turn.turnId}:assistant`, turn.text);
        this.store.set("native_relay_turns", id, { ...turn, status: "delivered" });
      } catch {
        if (!this.valid(turn)) continue;
        const attempts = turn.attempts + 1;
        if (attempts >= 20) {
          try {
            const work = await this.port.sessions(turn.owner, turn.agentId);
            if (!this.valid(turn)) continue;
            work.validateTarget(turn.sessionId);
            work.deliver({ eventId: `wake-failed-${turn.turnId}`, targetSessionId: turn.sessionId, text: "原生会话的回复未能同步，请在原会话中查看。" });
            this.store.set("native_relay_turns", id, { ...turn, attempts, status: "failed" });
            continue;
          } catch { /* Keep the original available for reconciliation. */ }
        }
        this.store.set("native_relay_turns", id, { ...turn, attempts });
      }
    }
  }
  /** Router already answers turns it started; those appear in its recent Host run events. */
  private async managed(partner: NativeRelayPartner, work: WorkSessions, turn: Turn) {
    const identity = JSON.stringify([turn.agentId, partner.operationId, turn.threadId, turn.turnId]);
    if (this.store.get("native_relay_managed", identity)) return true;
    const runs = work.getSession(turn.sessionId).runs.filter(run => run.runId);
    for (const run of runs) {
      const cached = this.store.get<string[]>("native_relay_run_turns", run.runId!);
      const turns = cached ?? await this.runTurns(this.port.host(partner), run.runId!, turn.threadId);
      if (!cached && run.phase === "finished") this.store.set("native_relay_run_turns", run.runId!, turns);
      if (turns.includes(turn.turnId)) {
        this.store.set("native_relay_managed", identity, run.runId);
        return true;
      }
    }
    // The native log can precede the POST acknowledgement or the run event journal.
    // Do not classify a turn as external until its session is settled.
    if (work.getSession(turn.sessionId).runs.some(run => run.phase !== "finished")) return undefined;
    const ledger = work.communication?.ledger;
    if (ledger?.busy(ledger.sessionForContext(turn.sessionId) ?? turn.sessionId).activeTurns.length) return undefined;
    return false;
  }
  private async runTurns(host: NativeRelayHost, runId: string, threadId: string) {
    const turns = new Set<string>();
    let after = 0;
    for (;;) {
      const result = await host.events(runId, after, 500);
      for (const { event } of result.events) {
        if (event.type !== "native.notification") continue;
        if (event.threadId === threadId && typeof event.turnId === "string" && event.turnId) turns.add(event.turnId);
        const notification = z.object({ method: z.string(), params: z.record(z.string(), z.unknown()).optional() }).passthrough().safeParse(event.notification);
        const params = notification.success ? notification.data.params : undefined;
        const id = z.object({ id: z.string() }).passthrough().safeParse(params?.turn);
        if (params?.threadId === threadId && id.success) turns.add(id.data.id);
      }
      if (!result.hasMore) break;
      if (result.cursor <= after) throw new Error("native_relay_cursor_stalled");
      after = result.cursor;
    }
    return [...turns];
  }
  private keepAlive(agentId: string) {
    const live = this.live.get(agentId);
    if (live?.active.size) this.port.touch(agentId);
  }
}
