import type { WorkSessions } from "@agent-router/server";
import type { CompletedTurns } from "./completed-turns.js";
import type { DurableStore } from "./store.js";
import { sessionOf } from "./partner-sessions.js";

/** Linked runs skip BusinessHost. Feed only completed private turns into the same
 * idempotent history + usage queue. Never index an envelope or a terminal log. */
export function watchLinkedTurns(work: WorkSessions, completed: CompletedTurns, store: DurableStore) {
  const { owner, agentId, communication: { ledger } } = work;
  const since = store.get<number>("external_session_since", agentId) ?? Date.now();
  store.set("external_session_since", agentId, since);
  function collect(key?: string) {
    try {
      const contexts = key ? [ledger.contextFor(key)] : work.list().map(s => s.sessionId);
      for (const context of contexts) {
        const session = sessionOf(context);
        if (!session.startsWith("ps-") && ledger.session(session)?.kind !== "owner_main") continue;
        let runs;
        try { runs = work.getSession(context).runs; } catch { continue; }
        for (const { runId, taskId, phase } of runs) {
          if (!runId || phase !== "finished" || store.get("employee_completed_turns", JSON.stringify([owner, agentId, runId]))) continue;
          const turn = ledger.turn(taskId);
          if (!turn?.finishedAt || turn.finishedAt < since) continue;
          const events = ledger.turnEvents(taskId);
          const first = events.find(event => event.role === "user");
          const last = events.findLast(event => event.role === "assistant" && typeof event.body.text === "string");
          if (!first || !last) {
            completed.enqueue({admission:{owner,agentId,kind:"owner",reference:taskId},outcome:turn.state,runId,sessionId:context,sessionKey:session,input:"",answer:"",finishedAt:turn.finishedAt});
            continue;
          }
          const display = first.body.display as { partnerMessage?: {text?: string}; threadOpening?: {asked?: string} } | undefined;
          const input = display?.partnerMessage?.text ?? display?.threadOpening?.asked ?? first.body.text;
          if (typeof input !== "string" || (first.senderType === "agent" && !display?.partnerMessage)) continue;
          const kind = first.senderType === "agent" ? "delegation" : "owner";
          const reference = typeof first.body.reference === "string" ? first.body.reference : taskId;
          completed.enqueue({ outcome:turn.state, admission: { owner, agentId, kind, reference }, runId, sessionId: context,
            sessionKey: session, input, answer: String(last.body.text) });
        }
      }
    } catch (error) { console.warn("linked_turn_index_failed", error instanceof Error ? error.name : "unknown"); }
  }
  const stop = ledger.listen(collect);
  collect();
  return stop;
}
