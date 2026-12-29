import { WakeLoop } from "./wake.js";
import { setImmediate as yieldLoop } from "node:timers/promises";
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
type Record = CompletedPartnerTurn & { waitingBinding?: boolean; attempts?: number; next?: number; status: "queued" | "completed" };
/** Durable bookkeeping queue: resolving public session identity never delays a foreground turn. */
export class CompletedTurns {
  private readonly loop = new WakeLoop(() => this.drain());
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
    if (this.store.insert(
      "employee_completed_turns",
      JSON.stringify([turn.admission.owner, turn.admission.agentId, turn.runId]),
      { ...turn, status: "queued" },
    )) this.wake();
  }
  publicSession(owner: string, agentId: string, hostSessionId: string) {
    return this.store.get<string>("employee_session_aliases", JSON.stringify([owner, agentId, hostSessionId]));
  }
  start(intervalMs = 1000) { this.loop.start(intervalMs); }
  wake() { this.loop.wake(); }
  tick() { return this.loop.tick(); }
  async close() { this.closed = true; await this.loop.close(); }
  private async *due<T>(collection: string) {
    // Bound a drain to work present when it started. New arrivals wait for the next tick.
    const until = Number(this.store.db.prepare("SELECT max(rowid) last FROM documents").get()?.last ?? 0);
    let after = 0;
    const now = Date.now();
    const page = this.store.db.prepare(`SELECT rowid,id,value FROM documents INDEXED BY document_status
      WHERE collection=? AND json_extract(value,'$.status')='queued' AND rowid>? AND rowid<=?
      AND coalesce(json_extract(value,'$.next'),0)<=? ORDER BY rowid LIMIT 25`);
    while (!this.closed) {
      const rows = page.all(collection, after, until, now);
      for (const row of rows) {
        after = Number(row.rowid);
        yield { id: String(row.id), value: JSON.parse(String(row.value)) as T };
      }
      if (rows.length < 25) break;
      await yieldLoop();
    }
  }
  private readonly bindings = new Set<string>();
  binding(agentId: string) {
    this.bindings.add(agentId);
    this.wake();
  }
  onAlias?: (agentId: string) => void;
  private async drain() {
    for (const agent of this.bindings) {
      this.store.db.prepare(`UPDATE documents SET value=json_remove(value,'$.next','$.waitingBinding')
        WHERE collection='employee_completed_turns' AND json_extract(value,'$.status')='queued'
        AND json_extract(value,'$.waitingBinding')=1 AND json_extract(value,'$.admission.agentId')=?`).run(agent);
    }
    this.bindings.clear();
    for await (const { id, value: turn } of this.due<Record>("employee_completed_turns")) {
      if (this.closed) return;
      try {
        const { owner, agentId } = turn.admission,
          work = await this.sessions(owner, agentId);
        const session = work.sessionForRun(turn.runId);
        if (!session) throw new Error("turn_session_pending");
        const { sessionId } = session;
        const ledgerTurn = work.communication?.ledger.turn(session.taskId);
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
          if (this.publicSession(owner, agentId, turn.sessionId) !== sessionId) {
            this.store.set("employee_session_aliases", JSON.stringify([owner, agentId, turn.sessionId]), sessionId);
            this.onAlias?.(agentId);
          }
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
      } catch (error) {
        // A concurrent purge may have removed this turn while resolving its session.
        const current = this.store.get<Record>("employee_completed_turns", id);
        if (current?.status === "queued") {
          const attempts = (current.attempts ?? 0) + 1;
          const { waitingBinding: _, ...prior } = current;
          this.store.set("employee_completed_turns", id, { ...prior, attempts,
            ...(error instanceof Error && error.message === "turn_session_pending" && { waitingBinding: true }), next: Date.now() + Math.min(60_000, 500 * 2 ** attempts) });
        }
      }
    }
    // Independent retries have no conversation content and never replay the history append.
    if (this.used)
      for await (const { id, value: j } of this.due<Job>("usage_jobs")) {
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
  idle() { return this.loop.idle(); }
}
