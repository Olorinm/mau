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
  partners(): NativeRelayPartner[];
  host(partner: NativeRelayPartner): NativeRelayHost;
  sessions(owner: string, agentId: string): Promise<WorkSessions>;
  /** Public Router session for a Host session, known after its first completed owner turn. */
  publicSession(owner: string, agentId: string, hostSessionId: string): string | undefined;
  touch(agentId: string): void;
  record?(owner: string, agentId: string, sessionId: string, source: string, text: string): void;
}
interface NativeRelayOptions { intervalMs?: number; clock?: () => number }

const page = z.object({
  epoch: z.string(), cursor: z.number().int().nonnegative(), hasMore: z.boolean(), historyTruncated: z.boolean().optional(),
  events: z.array(z.object({ sequence: z.number().int(), event: z.record(z.string(), z.unknown()) }).passthrough()),
}).passthrough();
const turnSchema = z.object({ id: z.string().min(1), status: z.string().optional(),
  items: z.array(z.record(z.string(), z.unknown())).default([]) }).passthrough();
interface Turn { agentId: string; owner: string; sessionId: string; threadId: string; turnId: string; text: string;
  status: "queued" | "delivered" | "managed" | "empty" | "failed"; attempts: number }
interface Live { threads: Map<string, { sessionId: string | null; checkedAt: number }>; active: Set<string>; }

/**
 * Delivers Codex turns that Router did not start (a root woken by its subagent's result) to the
 * owner's private conversation, and keeps the environment awake while native threads still run.
 */
export class NativeRelay {
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<void> | undefined;
  private closed = false;
  private readonly live = new Map<string, Live>();
  private readonly clock: () => number;
  constructor(private readonly store: DurableStore, private readonly port: NativeRelayPort, private readonly options: NativeRelayOptions = {}) {
    this.clock = options.clock ?? Date.now;
  }
  start() { this.timer = setInterval(() => { void this.tick(); }, this.options.intervalMs ?? 2000); this.timer.unref(); void this.tick(); }
  async tick() {
    if (this.closed) return;
    if (this.pending) return this.pending;
    this.pending = this.run().finally(() => { this.pending = undefined; }); return this.pending;
  }
  async close() { this.closed = true; if (this.timer) clearInterval(this.timer); await this.pending; }
  private async run() {
    const partners = this.port.partners();
    for (const partner of partners) {
      if (this.closed) return;
      // Sleeping or unreachable environments are retried next tick; stale activity never keeps them awake.
      try { await this.poll(partner); } catch { this.live.delete(partner.agentId); }
      this.keepAlive(partner.agentId);
    }
    for (const id of this.live.keys()) if (!partners.some(e => e.agentId === id)) this.live.delete(id);
    await this.drain();
  }
  private state(agentId: string) {
    let live = this.live.get(agentId);
    if (!live) { live = { threads: new Map(), active: new Set() }; this.live.set(agentId, live); }
    return live;
  }
  private async poll(partner: NativeRelayPartner) {
    const host = this.port.host(partner), key = partner.agentId;
    const saved = this.store.get<{ epoch: string; cursor: number }>("native_relay_cursors", key);
    let current;
    try { current = page.parse(await host.nativeEvents(partner.runtimeId, saved?.cursor ?? 0, 200, saved?.epoch)); }
    catch (error) {
      // A restarted Host has a new log; never replay it. Begin again from its current end.
      if (/native_event_epoch_changed|invalid_native_event_cursor/.test(String(error instanceof Error ? error.message : error))) {
        this.store.delete("native_relay_cursors", key); this.live.delete(key);
      }
      throw error;
    }
    const replaying = !saved || saved.epoch !== current.epoch || Boolean(current.historyTruncated);
    if (replaying) this.live.delete(key);
    for (let pages = 0; ; pages++) {
      for (const { event } of current.events) await this.observe(partner, event, replaying);
      this.store.set("native_relay_cursors", key, { epoch: current.epoch, cursor: current.cursor });
      if (!current.hasMore || pages >= 20 || this.closed) break;
      current = page.parse(await host.nativeEvents(partner.runtimeId, current.cursor, 200, current.epoch));
    }
  }
  private async observe(partner: NativeRelayPartner, event: Record<string, unknown>, replaying: boolean) {
    if (event.type === "session.notification") {
      if (event.method !== "chat" || typeof event.sessionId !== "string" || typeof event.threadId !== "string") return;
      const final = z.object({ state: z.literal("final"), runId: z.string().min(1),
        message: z.object({ text: z.string().optional(), content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())]).optional() }) }).safeParse(event.params);
      if (!final.success) return;
      const sessionId = this.port.publicSession(partner.owner, partner.agentId, event.sessionId);
      if (!sessionId) return;
      const work = await this.port.sessions(partner.owner, partner.agentId);
      try { work.validateTarget(sessionId); } catch { return; }
      const { content, text } = final.data.message;
      const answer = text ?? (typeof content === "string" ? content : content?.filter(item => item.type === "text").map(item => item.text ?? "").join(""));
      if (!answer?.trim()) return;
      const id = JSON.stringify([partner.agentId, partner.operationId, event.threadId, final.data.runId]);
      this.store.insert("native_relay_turns", id, { agentId: partner.agentId, owner: partner.owner, sessionId, threadId: event.threadId,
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
    const sessionId = await this.ownerSession(partner, threadId);
    if (!sessionId) return;
    const answer = [...turn.data.items].reverse().find(item => item.type === "agentMessage" && (item.phase === "final_answer" || item.phase === undefined));
    const text = typeof answer?.text === "string" ? answer.text.trim() : "";
    this.store.set("native_relay_turns", turn.data.id, { agentId: partner.agentId, owner: partner.owner, sessionId, threadId,
      turnId: turn.data.id, text, status: turn.data.status && turn.data.status !== "completed" ? "empty" : "queued", attempts: 0 } satisfies Turn);
  }
  /** Only the native thread of an owner private conversation qualifies; child and delegated threads do not. */
  private async ownerSession(partner: NativeRelayPartner, threadId: string) {
    const live = this.state(partner.agentId), known = live.threads.get(threadId);
    if (known && (known.sessionId || this.clock() - known.checkedAt < 60_000)) return known.sessionId;
    const response = z.object({ bindings: z.array(z.object({ sessionId: z.string(), nativeSessionId: z.string() }).passthrough()).default([]) })
      .passthrough().parse(await this.port.host(partner).nativeSessions({ runtimeId: partner.runtimeId, action: "bindings" }));
    const work = await this.port.sessions(partner.owner, partner.agentId), checkedAt = this.clock();
    for (const binding of response.bindings) {
      const sessionId = this.port.publicSession(partner.owner, partner.agentId, binding.sessionId);
      let owner = false;
      if (sessionId) try { work.validateTarget(sessionId); owner = true; } catch { /* Not an owner conversation. */ }
      live.threads.set(binding.nativeSessionId, { sessionId: owner ? sessionId! : null, checkedAt });
    }
    if (!live.threads.has(threadId)) live.threads.set(threadId, { sessionId: null, checkedAt });
    return live.threads.get(threadId)!.sessionId;
  }
  private async drain() {
    for (const { id, value: turn } of this.store.entriesByStatus<Turn>("native_relay_turns", ["queued"])) {
      if (this.closed) return;
      try {
        if (!turn.text) { this.store.set("native_relay_turns", id, { ...turn, status: "empty" }); continue; }
        const partner = this.port.partners().find(e => e.agentId === turn.agentId);
        if (!partner) continue;
        const work = await this.port.sessions(turn.owner, turn.agentId);
        if (await this.managed(partner, work, turn)) { this.store.set("native_relay_turns", id, { ...turn, status: "managed" }); continue; }
        work.deliver({ eventId: `wake-${turn.turnId}`, targetSessionId: turn.sessionId, text: turn.text });
        this.port.record?.(turn.owner, turn.agentId, turn.sessionId, `${turn.turnId}:assistant`, turn.text);
        this.store.set("native_relay_turns", id, { ...turn, status: "delivered" });
      } catch {
        const attempts = turn.attempts + 1;
        if (attempts >= 20) {
          try {
            const work = await this.port.sessions(turn.owner, turn.agentId);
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
