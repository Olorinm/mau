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
    private used?: (owner: string, agentId: string, sessionId: string, runId: string, timing: { at: number; durationMs: number; main: boolean }) => Promise<void>,
    /** Index the human request from the opening event, not the internal resume prompt. */
    private opening?: (agentId: string, sessionId: string, reference: string) => Promise<string | undefined>) {}
  enqueue(turn: CompletedPartnerTurn) {
    // Scheduled work contributes usage, never the owner's searchable conversation.
    if (turn.admission.kind === "schedule") turn = { ...turn, input: "", answer: "" };
    this.store.insert("employee_completed_turns", JSON.stringify([turn.admission.owner, turn.admission.agentId, turn.runId]), { ...turn, status: "queued" });
  }
  publicSession(owner: string, agentId: string, hostSessionId: string) {
    return this.store.get<string>("employee_session_aliases", JSON.stringify([owner, agentId, hostSessionId]));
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
        const session = work.list().find(session => session.runs.some(run => run.runId === turn.runId));
        if (!session) continue;
        const { sessionId } = session;
        const run = session.runs.find(run => run.runId === turn.runId)!;
        const ledgerTurn = work.communication?.ledger.turn(run.taskId);
        const at = turn.finishedAt || ledgerTurn?.finishedAt || Date.now();
        const start = turn.createdAt || ledgerTurn?.startedAt || at;
        const timing = { at, durationMs: Math.max(0, at - start), main: session.ownerConversation };
        if (turn.admission.kind !== "schedule") {
          this.store.set("employee_session_aliases", JSON.stringify([owner, agentId, turn.sessionId]), sessionId);
          const asked = turn.admission.kind === "owner" && turn.admission.reference.startsWith("po-")
            ? await this.opening?.(agentId, sessionId, turn.admission.reference) : undefined;
          this.history.append(owner, agentId, sessionId, `${turn.runId}:${turn.inputRole ?? "user"}`, asked ?? turn.input);
          this.history.append(owner, agentId, sessionId, `${turn.runId}:assistant`, turn.answer);
        }
        await this.used?.(owner, agentId, sessionId, turn.runId, timing).catch(() => undefined);
        this.store.transaction(() => {
          if (this.store.get<Record>("employee_completed_turns", id)?.status !== "queued") return;
          this.store.set("employee_completed_turns", id, { ...turn, status: "completed" });
        });
      } catch { /* Retain the durable queue for retry; never fail the owner turn. */ }
    }
  }
  async close() { this.closed = true; if (this.timer) clearInterval(this.timer); await this.pending; }
}
