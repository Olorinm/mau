import type { WorkSessions } from "@agent-router/server";
import type { CompletedPartnerTurn } from "./business-tools.js";
import { DurableStore } from "./store.js";
import { SessionHistory } from "./session-history.js";

type Timing = { at: number; durationMs: number | null; main: boolean; status: string };
interface Job {
  owner: string;
  agentId: string;
  sessionId: string;
  runId: string;
  timing: Timing;
  attempts: number;
  next: number;
  status: "queued";
}
type Record = CompletedPartnerTurn & { status: "queued" | "completed" };
/** Durable bookkeeping queue: resolving public session identity never delays a foreground turn. */
export class CompletedTurns {
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<void> | undefined;
  private closed = false;
  constructor(
    private store: DurableStore,
    private history: SessionHistory,
    private sessions: (owner: string, agentId: string) => Promise<WorkSessions>,
    /** A turn ended in a session: the product's count of what the session was used for. It never fails a turn's bookkeeping. */
    private used?: (owner: string, agentId: string, sessionId: string, runId: string, timing: Timing) => Promise<void>,
    /** Index the human request from the opening event, not the internal resume prompt. */
    private opening?: (agentId: string, sessionId: string, reference: string) => Promise<string | undefined>,
  ) {}
  enqueue(turn: CompletedPartnerTurn) {
    if (this.history.erased(turn.admission.owner, turn.admission.agentId, turn.sessionId)) return;
    // Scheduled work contributes usage, never the owner's searchable conversation.
    if (turn.admission.kind === "schedule" || (turn.outcome && turn.outcome !== "completed"))
      turn = { ...turn, input: "", answer: "" };
    this.store.insert(
      "employee_completed_turns",
      JSON.stringify([turn.admission.owner, turn.admission.agentId, turn.runId]),
      { ...turn, status: "queued" },
    );
  }
  publicSession(owner: string, agentId: string, hostSessionId: string) {
    return this.store.get<string>("employee_session_aliases", JSON.stringify([owner, agentId, hostSessionId]));
  }
  start() {
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    this.timer.unref();
    void this.tick();
  }
  async tick() {
    if (this.closed) return;
    if (this.pending) return this.pending;
    this.pending = this.drain().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async drain() {
    for (const { id, value: turn } of this.store
      .entriesByStatus<Record>("employee_completed_turns", ["queued"])
      .slice(0, 100)) {
      if (this.closed) return;
      try {
        const { owner, agentId } = turn.admission,
          work = await this.sessions(owner, agentId);
        const session = work.list().find((session) => session.runs.some((run) => run.runId === turn.runId));
        if (!session) continue;
        const { sessionId } = session;
        const run = session.runs.find((run) => run.runId === turn.runId)!;
        const ledgerTurn = work.communication?.ledger.turn(run.taskId);
        const at = turn.finishedAt || ledgerTurn?.finishedAt || Date.now();
        const start = turn.createdAt || ledgerTurn?.startedAt;
        const timing = {
          at,
          durationMs: start && at >= start ? at - start : null,
          main: session.ownerConversation,
          status: turn.outcome ?? "completed",
        };
        if (this.history.erased(owner, agentId, sessionId)) {
          this.store.delete("employee_completed_turns", id);
          continue;
        }
        if (turn.admission.kind !== "schedule" && timing.status === "completed") {
          this.store.set("employee_session_aliases", JSON.stringify([owner, agentId, turn.sessionId]), sessionId);
          const asked =
            turn.admission.kind === "owner" && turn.admission.reference.startsWith("po-")
              ? await this.opening?.(agentId, sessionId, turn.admission.reference)
              : undefined;
          if (this.history.erased(owner, agentId, sessionId)) continue;
          this.history.append(owner, agentId, sessionId, `${turn.runId}:${turn.inputRole ?? "user"}`, asked ?? turn.input);
          this.history.append(owner, agentId, sessionId, `${turn.runId}:assistant`, turn.answer);
        }

        this.store.transaction(() => {
          if (this.store.get<Record>("employee_completed_turns", id)?.status !== "queued") return;
          if (this.used)
            this.store.insert("usage_jobs", id, {
              owner,
              agentId,
              sessionId,
              runId: turn.runId,
              timing,
              attempts: 0,
              next: 0,
              status: "queued",
            } satisfies Job);
          this.store.set("employee_completed_turns", id, { ...turn, input: "", answer: "", status: "completed" });
        });
      } catch {
        /* Retain the durable queue for retry; never fail the owner turn. */
      }
    }
    // Independent retries have no conversation content and never replay the history append.
    if (this.used)
      for (const { id, value: j } of this.store
        .entriesByStatus<Job>("usage_jobs", ["queued"])
        .filter((r) => r.value.next <= Date.now())
        .slice(0, 100)) {
        if (this.closed) return;
        try {
          await this.used(j.owner, j.agentId, j.sessionId, j.runId, j.timing);
          this.store.delete("usage_jobs", id);
        } catch {
          const attempts = j.attempts + 1;
          this.store.set("usage_jobs", id, { ...j, attempts, next: Date.now() + Math.min(3600000, 1000 * 2 ** attempts) });
        }
      }
  }
  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.pending;
  }
}
