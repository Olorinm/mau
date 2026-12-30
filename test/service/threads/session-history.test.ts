import { expect, it } from "vitest";
import { DurableStore } from "../../../src/store.js";
import { SessionHistory } from "../../../src/session-history.js";

it("retrieves original Chinese/Latin history with owner isolation, literal queries and idempotent imports", () => {
  const store = new DurableStore(":memory:", "test");
  try {
    const history = new SessionHistory(store, (owner, agent) => { if (agent !== `${owner}-agent`) throw new Error("not_owned"); });
    history.append("alice", "alice-agent", "one", "run:user", "王总的邮件：明天下午三点开会，no sudo.");
    history.append("bob", "bob-agent", "one", "run:user", "王总的邮件 secret");
    expect(history.search("alice", "alice-agent", { query: "王总的邮件" }).data).toHaveLength(1);
    expect(history.search("alice", "alice-agent", { query: "王总" }).data).toHaveLength(1);
    expect(history.search("alice", "alice-agent", { query: "NO SUDO" }).data).toHaveLength(1);
    expect(history.search("alice", "alice-agent", { query: "%" }).data).toHaveLength(0);
    expect(() => history.search("bob", "alice-agent", { query: "邮件" })).toThrow("not_owned");
    const page = { source: "native", items: [{ id: "native1", items: [{ text: "完整历史原文内容" }] }], cursor: "next" };
    history.importPage("alice", "alice-agent", "two", page); history.importPage("alice", "alice-agent", "two", page);
    const first = history.inventory("alice", undefined, 0, 1);
    expect(first.nextOffset).toBe(1);
    const last = history.inventory("alice", undefined, first.nextOffset!, 1);
    expect(last.nextOffset).toBeUndefined();
    expect([...first.sessions, ...last.sessions].map(s => [s.agentId, s.id]).sort()).toEqual([["alice-agent", "one"], ["alice-agent", "two"]]);
    expect(() => history.inventory("alice", "bob-agent", 0, 1)).toThrow("not_owned");
    const hits = history.search("alice", "alice-agent", { query: "原文内容" });
    expect(hits.data).toHaveLength(1); expect(JSON.parse(String(hits.data[0]!.text))).toEqual(page.items[0]);
    history.append("alice", "alice-agent", "one", "run:user", "updated original");
    expect(history.search("alice", "alice-agent", { query: "王总" }).data).toHaveLength(0);
  } finally { store.close(); }
});

it("fences an in-flight native import and erases only the requested agent prefix and windows", async () => {
  const store = new DurableStore(":memory:", "scope");
  try {
    const history = new SessionHistory(store, () => {});
    for (const collection of ["business_turn_inputs", "business_run_requests"]) {
      for (const agent of ["a", "aa"]) for (const id of ["host", "later"]) {
        const data = { sessionId: id, input: "erase" };
        store.set(collection, agent + ":op:" + id, collection === "business_turn_inputs" ? data : { request: data });
      }
    }
    const pending = history.importBatches("owner", "a", "chat.w2", { source: "native",
      items: Array.from({ length: 24 }, (_, id) => ({ id: String(id), text: "erase" })) });
    expect(store.db.prepare("SELECT count(*) n FROM memory_history").get()?.n).toBe(10);
    history.purge("owner", "a", "chat", 2, ["host"]);
    await pending;
    expect(store.db.prepare("SELECT count(*) n FROM memory_history").get()?.n).toBe(0);
    expect(store.db.prepare("SELECT count(*) n FROM memory_history_fts WHERE memory_history_fts MATCH 'erase'").get()?.n).toBe(0);
    for (const collection of ["business_turn_inputs", "business_run_requests"])
      expect(store.entries(collection).map(r => r.id)).toEqual(["a:op:later", "aa:op:host", "aa:op:later"]);
  } finally { store.close(); }
});

it("keeps the author of an owner quote and a sender note through old and current deliveries", () => {
  const store = new DurableStore(":memory:", "test");
  try {
    const history = new SessionHistory(store, () => {});
    const append = (run: string, body: object) => {
      history.append("alice", "reviewer", "job", run + ":tool", JSON.stringify({ output: JSON.stringify(body) }));
      history.append("alice", "reviewer", "job", run + ":assistant", "Checked");
    };
    const from = { partner: "Research" };
    append("legacy", { from, ownerAsked: "Review the plan", message: "Check the budget" });
    append("new", { from, ownerAsked: "Compare options", supplements: ["For April"], note: "Review the forecast" });
    append("round", { from, ownerAsked: "Which one?", results: [{ answer: "Option three" }] });
    const read = history.read("alice", "reviewer", { sessionId: "job" });
    expect(read.turns).toMatchObject([
      { by: "owner", asked: "Review the plan", noteBy: "Research", note: "Check the budget" },
      { by: "owner", asked: "Compare options\nFor April", noteBy: "Research", note: "Review the forecast" },
      { by: "partners' results", asked: expect.stringContaining("Option three") },
    ]);
    expect(history.places("alice", "reviewer", { query: "forecast" }).places)
      .toMatchObject([{ by: "Research", part: "note", text: "Review the forecast" }]);
    expect(history.places("alice", "reviewer", { query: "options" }).places)
      .toMatchObject([{ by: "owner", part: "asked", text: "Compare options\nFor April" }]);
  } finally { store.close(); }
});
