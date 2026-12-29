import { expect, it } from "vitest";
import { ServiceHttp } from "@agent-router/server";
import { BusinessHost, type PartnerTools } from "../../../src/business-tools.js";
import { DurableStore } from "../../../src/store.js";

it("keeps memory independent of duty across writes, restart, fork and scheduled continuation", async () => {
  const store = new DurableStore(":memory:", "memory-test");
  let current = "MEMORY: first", run = 0;
  const requests: any[] = [], completions: unknown[] = [];
  const snapshots = new Map<string,string>();
  const partner: PartnerTools = { definitions: [], context: (admission, _input, key) => {
    if (key && !snapshots.has(key) && admission.kind !== "schedule") snapshots.set(key, current);
    return key && snapshots.has(key) ? { text: snapshots.get(key)! } : undefined;
  }, inheritMemory(source, target) { snapshots.set(target, snapshots.get(source)!); }, execute: async () => ({}) };
  const http = new class extends ServiceHttp {
    override async request(path: string, options: any = {}) {
      if (path === "/v1/native-sessions") return {};
      if (path === "/v1/runs") { requests.push(options.body); return { id: `run-${++run}`, sessionId: options.body.sessionId, runtimeId: "native", status: "completed", answer: "done" }; }
      throw new Error("unexpected_request");
    }
  }("https://host.test", "token");
  const owner = { kind: "owner" as const, owner: "alice", agentId: "partner", reference: "input" };
  const make = () => new BusinessHost(http, undefined, store, "partner:binding", undefined, { owner: "alice", agentId: "partner" }, partner, turn => completions.push(turn));
  const input = { sessionId: "first", runtimeId: "native", instructions: "Stable role", input: "hi", admission: owner };
  try {
    let host = make(); await host.start(input);
    current = "MEMORY: updated"; host = make(); await host.start({ ...input, instructions: "Changed role" });
    expect(requests[1].instructions).toBe("Changed role\n\nMEMORY: first");
    await host.nativeSessions({ runtimeId: "native", action: "fork", sessionId: "first", targetSessionId: "child" });
    await host.start({ ...input, sessionId: "child", instructions: "" });
    expect(requests[2].instructions).toBe("MEMORY: first");
    await host.start({ ...input, sessionId: "second", instructions: "Changed role" });
    expect(requests[3].instructions).toBe("Changed role\n\nMEMORY: updated");
    const schedule = { ...owner, kind: "schedule" as const, toolGrants: {} };
    await host.start({ ...input, instructions: "", admission: schedule });
    expect(requests[4].instructions).toBe("MEMORY: first");
    await host.start({ ...input, sessionId: "scheduled", instructions: "", admission: schedule });
    expect(requests[5].instructions).toBe("");
    expect(completions).toHaveLength(6);
  } finally { store.close(); }
});

it("initializes the memory snapshot independently of a saved tool catalog", async () => {
  const store = new DurableStore(":memory:", "catalog-only"); let body: any, snapshots = 0, memory = "current memory";
  store.set("business_session_catalog", "agent:binding:session", []);
  const http = new class extends ServiceHttp { override async request(_path: string, options: any) { body = options.body; return { id: "run", sessionId: "session", runtimeId: "native", status: "running", answer: "" }; } }("https://host.test", "token");
  try {
    const host = new BusinessHost(http, undefined, store, "agent:binding", undefined, { owner: "alice", agentId: "agent" },
      { definitions: [], context: () => { snapshots++; return { text: memory }; }, execute: async () => ({}) });
    const input = { sessionId: "session", runtimeId: "native", instructions: "Stable role", input: "hi",
      admission: { kind: "owner" as const, owner: "alice", agentId: "agent", reference: "request" } };
    await host.start(input);
    expect(body.instructions).toBe("Stable role\n\ncurrent memory");
    expect(snapshots).toBe(1);
    memory = "later memory";
    await host.start(input);
    expect(body.instructions).toBe("Stable role\n\nlater memory");
    expect(snapshots).toBe(2);
  } finally { store.close(); }
});
