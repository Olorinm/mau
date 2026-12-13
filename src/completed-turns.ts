import type { WorkSessions } from "@agent-router/server";
import type { CompletedPartnerTurn } from "./business-tools.js";
import { DurableStore } from "./store.js";
import { SessionHistory } from "./session-history.js";

type Record = CompletedPartnerTurn & { status: "queued" | "completed" };
/** Durable bookkeeping queue: resolving public session identity never delays a foreground turn. */
export class CompletedTurns {
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<void> | undefined;
  private closed = false;
  constructor(private store: DurableStore, private history: SessionHistory,
    private sessions: (owner: string, agentId: string) => Promise<WorkSessions>,
    /** A turn ended in a session: the product's count of what the session was used for. It never fails a turn's bookkeeping. */
    private used?: (owner: string, agentId: string, sessionId: string, runId: string) => Promise<void>,
    /** Index the human request from the opening event, not the internal resume prompt. */
    private opening?: (agentId: string, sessionId: string, reference: string) => Promise<string | undefined>) {}
  enqueue(turn: CompletedPartnerTurn) {
    if (turn.admission.kind === "schedule") return;
    this.store.insert("employee_completed_turns", JSON.stringify([turn.admission.owner, turn.admission.agentId, turn.runId]), { ...turn, status: "queued" });
  }
  publicSession(owner: string, agentId: string, hostSessionId: string) {
    return this.store.get<string>("employee_session_aliases", JSON.stringify([owner, agentId, hostSessionId]));
  }
  memoryReminder(owner: string, agentId: string, sessionId: string) {
    const count = this.store.get<number>("memory_reminder_turns", JSON.stringify([owner, agentId, sessionId]));
    return count && count % 10 === 0 ? "Keep lasting preferences, reusable facts and current responsibilities in memory when appropriate." : "";
  }
  start() { this.timer = setInterval(() => { void this.tick(); }, 1000); this.timer.unref(); void this.tick(); }
  async tick() {
    if (this.closed) return;
    if (this.pending) return this.pending;
    this.pending = this.drain().finally(() => { this.pending = undefined; }); return this.pending;
  }
  private async drain() {
    for (const { id, value: turn } of this.store.entriesByStatus<Record>("employee_completed_turns", ["queued"]).slice(0, 100)) {
      if (this.closed) return;
      try {
        const { owner, agentId } = turn.admission, work = await this.sessions(owner, agentId);
        const sessionId = work.list().find(session => session.runs.some(run => run.runId === turn.runId))?.sessionId;
        if (!sessionId) continue;
        this.store.set("employee_session_aliases", JSON.stringify([owner, agentId, turn.sessionId]), sessionId);
        const asked = turn.admission.kind === "owner" && turn.admission.reference.startsWith("po-")
          ? await this.opening?.(agentId, sessionId, turn.admission.reference) : undefined;
        this.history.append(owner, agentId, sessionId, `${turn.runId}:${turn.inputRole ?? "user"}`, asked ?? turn.input);
        this.history.append(owner, agentId, sessionId, `${turn.runId}:assistant`, turn.answer);
        await this.used?.(owner, agentId, sessionId, turn.runId).catch(() => undefined);
        this.store.transaction(() => {
          if (this.store.get<Record>("employee_completed_turns", id)?.status !== "queued") return;
          if (turn.admission.kind === "owner") {
            const key = JSON.stringify([owner, agentId, sessionId]);
            const count = this.store.get<number>("memory_reminder_turns", key) ?? 0;
            this.store.set("memory_reminder_turns", key, count + 1);
          }
          this.store.set("employee_completed_turns", id, { ...turn, status: "completed" });
        });
      } catch { /* Retain the durable queue for retry; never fail the owner turn. */ }
    }
  }
  async close() { this.closed = true; if (this.timer) clearInterval(this.timer); await this.pending; }
}
