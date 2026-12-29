import { expect, it, vi } from "vitest";
import type { WorkSessions } from "@agent-router/server";
import { DurableStore } from "../../../src/store.js";
import { SessionHistory } from "../../../src/session-history.js";
import { CompletedTurns } from "../../../src/completed-turns.js";

it("durably maps observed Host turns to public session IDs and preserves original delegated input", async () => {
  const store = new DurableStore(":memory:", "queue");
  const history = new SessionHistory(store, () => {});
  const source = vi.fn().mockRejectedValueOnce(new Error("temporarily_unavailable")).mockResolvedValue({
    sessionForRun: () => ({ sessionId: "public-conversation", taskId: "task" }),
  } as unknown as WorkSessions);
  let queue = new CompletedTurns(store, history, source);
  const turn = { admission: { kind: "owner" as const, owner: "alice", agentId: "agent", reference: "input" },
    sessionId: "h-internal", sessionKey: "scope:h-internal", runId: "run", input: "王总邮件内容", answer: "原文答复" };
  try {
    queue.enqueue(turn); await queue.tick();
    expect(history.search("alice", "agent", { query: "王总" }).data).toHaveLength(0);
    await queue.close(); queue = new CompletedTurns(store, history, source);
    const [{ id, value }] = store.entries<{ next: number }>("employee_completed_turns");
    expect(value.next).toBeGreaterThan(0);
    store.set("employee_completed_turns", id, { ...value, next: 0 });
    await queue.tick(); queue.enqueue(turn); await queue.tick();
    expect(history.search("alice", "agent", { query: "王总", sessionId: "public-conversation" }).data).toHaveLength(1);
    expect(queue.publicSession("alice", "agent", "h-internal")).toBe("public-conversation");
    queue.enqueue({ ...turn, admission: { ...turn.admission, kind: "schedule" } }); await queue.tick();
  } finally { await queue.close(); store.close(); }
});

it("yields across SQL pages and backs off unresolved runs without starving newer work", async () => {
  const store = new DurableStore(":memory:", "pages");
  const history = new SessionHistory(store, () => {});
  const sessionForRun = vi.fn((id: string) => id === "100" ? { sessionId: "public", taskId: id } : undefined);
  const source = async () => ({ sessionForRun } as unknown as WorkSessions);
  const queue = new CompletedTurns(store, history, source);
  const entries = vi.spyOn(store, "entriesByStatus");
  try {
    for (let i = 0; i < 101; i++) queue.enqueue({
      admission: { kind: "owner", owner: "alice", agentId: "a", reference: "open" },
      sessionId: "host", sessionKey: "a:host", runId: String(i), input: "hello", answer: "world",
    });
    const draining = queue.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sessionForRun.mock.calls.length).toBeLessThan(101);
    await draining;
    expect(queue.publicSession("alice", "a", "host")).toBe("public");
    expect(entries).not.toHaveBeenCalled();
    expect(store.get("employee_completed_turns", JSON.stringify(["alice", "a", "0"]))).toMatchObject({ attempts: 1 });
  } finally { await queue.close(); store.close(); }
});

it("coalesces arrivals during a drain and retries only missing session bindings on a binding hint", async () => {
  const store = new DurableStore(":memory:", "queue");
  const history = new SessionHistory(store, () => {});
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let ready = false, failures = 0;
  const work = { sessionForRun: (id: string) => {
    if (id === "offline") { failures++; throw new Error("offline"); }
    if (id === "early" && !ready) return;
    return { sessionId: "public-" + id, taskId: id };
  } } as unknown as WorkSessions;
  const source = vi.fn(async () => work).mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return work;
  });
  const queue = new CompletedTurns(store, history, source);
  const submit = (id: string) => queue.enqueue({ admission: { kind: "owner", owner: "alice", agentId: "agent", reference: id },
    sessionId: "h-" + id, sessionKey: "scope:h-" + id, runId: id, input: "question", answer: "answer" });
  try {
    queue.start(60_000);
    await queue.idle();
    submit("early");
    await entered.promise;
    submit("offline");
    submit("new");
    for (let n = 0; n < 50; n++) queue.wake();
    resume.resolve();
    await queue.idle();
    expect(queue.publicSession("alice", "agent", "h-new")).toBe("public-new");
    expect(queue.publicSession("alice", "agent", "h-early")).toBeUndefined();
    ready = true;
    queue.binding("agent");
    await queue.idle();
    expect(queue.publicSession("alice", "agent", "h-early")).toBe("public-early");
    expect(failures).toBe(1);
    expect(source).toHaveBeenCalledTimes(4);
  } finally { resume.resolve(); await queue.close(); store.close(); }
});
