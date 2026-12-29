import { afterEach, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { telemetryCounts } from "../../../src/scheduled-telemetry.js";
import { DurableStore } from "../../../src/store.js";
import { ProactiveWork, nextOccurrence, inQuietHours, proactiveRuleInput, type ProactivePort, type WorkSnapshot } from "../../../src/proactive.js";
import { RouterError } from "@agent-router/server";
const stores: DurableStore[] = [];
afterEach(() => { stores.splice(0).forEach(s => s.close()); });
const result = (version = "1") => `Report ${version}`;
function fixture() {
  const store = new DurableStore(":memory:", "proactive"); stores.push(store);
  let now = new Date("2026-10-29T01:00:00Z"), authorized = true, answer: unknown = result(), loseSubmit = false;
  const works = new Map<string, WorkSnapshot>(), deliveries = new Map<string, { status: string }>();
  const submitted: any[] = [], notifications: any[] = [];
  const port: ProactivePort = {
    async validate(rule) { if (rule.owner !== "alice" || rule.targetSessionId !== "owner-main") throw new Error("scope"); },
    async authorized() { return authorized; },
    async submit(_rule, input) {
      submitted.push(input);
      const work = { eventId: input.eventId, taskId: "task", sessionId: input.sessionId, status: "completed", answer: String(answer) };
      works.set(input.eventId, work);
      if (loseSubmit) { loseSubmit = false; throw new Error("connection_lost"); }
      return work;
    },
    async lookup(_rule, id) { return works.get(id) ?? null; },
    async deliver(_rule, input) { notifications.push(input); const receipt = { status: "sent" }; deliveries.set(input.eventId, receipt); return receipt; },
    async delivery(_rule, id) { return deliveries.get(id) ?? null; },
    async cancel(_rule, id) { const work = works.get(id); if (work) works.set(id, { ...work, status: "cancelled" }); },
    confirmations: {
      async ask(proposal) { if (!reachable) throw new Error("no_owner_conversation"); cards.set(proposal.id, "pending"); },
      async answer(proposal) { return cards.get(proposal.id) ?? "expired"; },
      async withdraw(proposal) { withdrawn.push(proposal.id); cards.delete(proposal.id); },
    },
  };
  const cards = new Map<string, "pending" | "confirmed" | "rejected">(), withdrawn: string[] = []; let reachable = true;
  const service = new ProactiveWork(store, port, () => now);
  return { store, service, port, works, submitted, notifications, deliveries, cards, withdrawn, setReachable: (value: boolean) => { reachable = value; },
    setNow: (value: string) => { now = new Date(value); },
    setAnswer: (value: unknown) => { answer = value; },
    setAuthorized: (value: boolean) => { authorized = value; },
    lose: () => { loseSubmit = true; }, clock: () => now,
    input: { agentId: "11111111-1111-4111-8111-111111111111", targetSessionId: "owner-main", name: "Check mail", goal: "Find new actionable mail",
      schedule: { type: "interval" as const, minutes: 5 }, timeZone: "Asia/Shanghai", connections: ["gmail"], status: "active" as const },
  };
}

it("persists a trigger before dispatch, queries a lost submission, and atomically records a report plus notification", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  const trigger = await f.service.runNow("alice", rule.id, "request-1");
  f.lose(); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("submitting");
  expect(f.notifications).toEqual([]);
  await f.service.close();
  const reopened = new ProactiveWork(f.store, f.port, f.clock);
  await reopened.tick();
  expect(f.submitted).toHaveLength(1); expect(f.notifications).toHaveLength(1);
  expect(f.notifications[0].text).toBe("Report 1");
  expect(reopened.notices("alice", rule.id)[0]!.status).toBe("sent");
  expect((await reopened.runNow("alice", rule.id, "request-1")).id).toBe(trigger.id);
  await reopened.tick(); expect(f.notifications).toHaveLength(1);
  expect(f.submitted[0].admission).toMatchObject({ kind: "schedule", owner: "alice", reference: trigger.id, toolGrants: { connectedApps: { connections: ["gmail"] } } });
  expect(f.submitted[0].sessionId).not.toBe(f.input.targetSessionId);
});

it("coalesces missed intervals, prevents overlapping runs, enforces daily budgets and isolates owner APIs", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, maxRunsPerDay: 1 });
  f.setNow("2026-10-29T02:00:00Z"); await f.service.tick();
  expect(f.submitted).toHaveLength(1);
  expect(f.service.rule("alice", rule.id).nextAt).toBe("2026-10-29T16:00:00.000Z");
  expect(f.service.overview("alice")[0]).toMatchObject({ used: 1, resumeAt: "2026-10-29T16:00:00.000Z", execution: "completed", delivery: "sent" });
  await expect(f.service.runNow("alice", rule.id, "manual")).rejects.toThrow("proactive_daily_budget_exhausted");
  expect(() => f.service.rule("bob", rule.id)).toThrow("proactive_rule_not_found");
  expect(f.service.list("bob")).toEqual([]);
  f.setNow("2026-10-30T02:00:00Z");
  const first = await f.service.runNow("alice", rule.id, "second-day");
  await expect(f.service.runNow("alice", rule.id, "overlap")).rejects.toThrow("proactive_rule_has_active_run");
  expect(f.service.rule("alice", rule.id).activeRun).toBe(first.id);
});

it("passes only delivered recent reports and requires explicit quiet even on identical text", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  for (const key of ["one", "two", "three"]) {
    await f.service.runNow("alice", rule.id, key);
    await f.service.tick();
  }
  expect(f.notifications).toHaveLength(3);
  expect(f.submitted[1].context.recentReports).toMatchObject([{ report: "Report 1" }]);
  const submit = f.port.submit;
  f.port.submit = async (task, input) => {
    expect(f.service.quiet(input.admission, input.eventId)).toEqual({ status: "quiet" });
    return submit(task, input);
  };
  f.setAnswer("");
  await f.service.runNow("alice", rule.id, "quiet");
  await f.service.tick();
  expect(f.notifications).toHaveLength(3);
  expect(f.service.runs("alice", rule.id)[0]?.result?.decision).toBe("quiet");
});

it("deduplicates consecutive empty reports but warns again after recovery", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  for (const [index, text] of ["", "  ", "recovered", ""].entries()) {
    f.setAnswer(text);
    await f.service.runNow("alice", rule.id, String(index));
    await f.service.tick();
  }
  expect(f.notifications.map(n => n.text)).toEqual([expect.stringContaining("empty_report"), "recovered", expect.stringContaining("empty_report")]);
});

it("pauses before dispatch, gates pending notification during quiet hours, and sends authorization needs once", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, schedule: { type: "daily", at: "08:00" }, quietHours: { start: "09:00", end: "10:00" } });
  const queued = await f.service.runNow("alice", rule.id, "first");
  await f.service.state("alice", rule.id, "paused"); await f.service.tick();
  expect(f.submitted).toHaveLength(0);
  expect(f.service.allows({ kind: "schedule", owner: "alice", agentId: rule.agentId, reference: queued.id, toolGrants: {} })).toBe(false);
  await f.service.state("alice", rule.id, "active"); await f.service.tick(); expect(f.notifications).toHaveLength(0);
  f.setNow("2026-10-29T02:00:00Z"); await f.service.tick(); expect(f.notifications).toHaveLength(1);
  f.setAuthorized(false);
  await f.service.runNow("alice", rule.id, "expired"); await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("authorization_required");
  expect(f.notifications).toHaveLength(2); await f.service.tick(); expect(f.notifications).toHaveLength(2);
  await expect(f.service.state("alice", rule.id, "active")).rejects.toThrow("proactive_authorization_required");
});

it("daily schedules handle daylight saving gaps and repeated hours once per local date", () => {
  const daily = { schedule: { type: "daily" as const, at: "02:30" }, timeZone: "America/New_York" };
  expect(nextOccurrence(daily, new Date("2026-03-08T05:00:00Z"))).toBe("2026-03-09T06:30:00.000Z");
  const repeat = { schedule: { type: "daily" as const, at: "01:30" }, timeZone: "America/New_York" };
  expect(nextOccurrence(repeat, new Date("2026-11-01T04:00:00Z"))).toBe("2026-11-01T05:30:00.000Z");
  expect(nextOccurrence(repeat, new Date("2026-11-01T05:30:00Z"))).toBe("2026-11-02T06:30:00.000Z");
  expect(inQuietHours({ timeZone: "Asia/Shanghai", quietHours: { start: "22:00", end: "08:00" } }, new Date("2026-10-29T23:00:00Z"))).toBe(true);
});

it("unknown executions are queried without replay and expired running work is cancelled", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, timeoutSeconds: 30, notifications: "none" });
  const first = await f.service.runNow("alice", rule.id, "uncertain"); f.lose(); await f.service.tick();
  f.works.set(first.id, { ...f.works.get(first.id)!, outcomeUnknown: true, status: "unknown" }); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("uncertain");
  f.works.delete(first.id); await f.service.tick(); expect(f.submitted).toHaveLength(1);
  f.works.set(first.id, { eventId: first.id, taskId: "task", sessionId: "session", status: "working", answer: "" });
  f.setNow("2026-10-29T01:01:00Z"); await f.service.tick(); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("running");
  expect(f.submitted).toHaveLength(1);
  expect(f.notifications).toHaveLength(0); expect(f.submitted).toHaveLength(1);
});

it("does not allow quiet to mask an authorization error in a trusted receipt", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, notifications: "none" });
  const submit = f.port.submit;
  f.port.submit = async (task, input) => {
    f.service.sourceCall(input.eventId, "read", { status: "failed", error: "mail_auth_failed" });
    expect(f.service.quiet(input.admission, input.eventId)).toMatchObject({ error: "authorization_required" });
    return submit(task, input);
  };
  await f.service.runNow("alice", rule.id, "auth"); await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("authorization_required");
  expect(f.notifications).toHaveLength(0);
});

it("never charges an unsuccessful authorization precheck", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, precheck: { connectionId: "gmail", tool: "read" } });
  f.port.check = async () => { throw new Error("authorization_required"); };
  await f.service.runNow("alice", rule.id, "check"); await f.service.tick();
  expect(f.service.overview("alice")[0]).toMatchObject({ used: 0, status: "authorization_required" });
  expect(f.notifications).toHaveLength(1);
});

it("cancels queued work locally and cancels an in-flight submission without creating a replacement", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  await f.service.runNow("alice", rule.id, "queued"); await f.service.cancel("alice", rule.id); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("cancelled");
  expect(f.service.rule("alice", rule.id).activeRun).toBeUndefined(); expect(f.submitted).toHaveLength(0);
  let finish!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { finish = resolve; });
  f.port.submit = async (_rule, input) => {
    f.submitted.push(input); entered(); await blocked;
    const work = { eventId: input.eventId, taskId: "task", sessionId: input.sessionId, status: "working", answer: "" };
    f.works.set(input.eventId, work); return work;
  };
  const trigger = await f.service.runNow("alice", rule.id, "submitting"), tick = f.service.tick();
  await started; await f.service.cancel("alice", rule.id);
  expect(f.service.allows({ kind: "schedule", owner: "alice", agentId: rule.agentId, reference: trigger.id, toolGrants: {} })).toBe(false);
  finish(); await tick; await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("cancelled"); expect(f.submitted).toHaveLength(1); expect(f.notifications).toHaveLength(0);
});

it("records provider notification failure distinctly and does not mint another delivery", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  let calls = 0;
  f.port.deliver = async () => { calls++; return { status: "failed", error: "provider_rejected" }; };
  await f.service.runNow("alice", rule.id, "notice"); await f.service.tick(); await f.service.tick();
  expect(f.service.notices("alice", rule.id)[0]).toMatchObject({ status: "failed", error: "provider_rejected" });
  expect(f.service.overview("alice")[0]).toMatchObject({ execution: "completed", delivery: "failed" });
  expect(calls).toBe(1);
});

it("holds paused delivery after an asynchronous lookup and reconciles notices in their original partner scope", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  let paused = false;
  f.port.delivery = async () => { if (!paused) { paused = true; await f.service.state("alice", rule.id, "paused"); } return null; };
  await f.service.runNow("alice", rule.id, "pause-while-looking-up"); await f.service.tick();
  expect(f.notifications).toHaveLength(0); expect(f.service.notices("alice", rule.id)[0]!.status).toBe("queued");
  await f.service.save("alice", { ...f.input, agentId: "22222222-2222-4222-8222-222222222222" }, rule.id, rule.version);
  let queriedAgent: string | undefined;
  f.port.delivery = async original => { queriedAgent = original.agentId; return { status: "sent", externalId: "old-receipt" }; };
  await f.service.tick();
  expect(queriedAgent).toBe(rule.agentId); expect(f.notifications).toHaveLength(0);
  expect(f.service.notices("alice", rule.id)[0]).toMatchObject({ status: "sent", externalId: "old-receipt" });
});

it("stores the current rule schema, rejects removed kind fields and reuses the rule session", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  expect(rule).toMatchObject({ execution: { type: "agent" }, session: { type: "rule" } });
  expect(rule).not.toHaveProperty("kind"); expect(rule).not.toHaveProperty("preset");
  expect(f.store.get("rules", rule.id)).toEqual(rule);
  expect(f.service.rule("alice", rule.id)).toEqual(rule);
  expect(f.service.list("alice")).toEqual([rule]);
  for (const kind of ["schedule", "heartbeat"]) {
    expect(proactiveRuleInput.safeParse({ ...f.input, kind }).success).toBe(false);
    await expect(f.service.save("alice", { ...f.input, kind })).rejects.toThrow();
  }
  await f.service.runNow("alice", rule.id, "rule-1"); await f.service.tick();
  await f.service.runNow("alice", rule.id, "rule-2"); await f.service.tick();
  expect(f.submitted.map(value => value.sessionId)).toEqual([`mau-rule-${rule.id}`, `mau-rule-${rule.id}`]);
  expect(f.submitted[0].input).toContain("saved task. Goal:");
});

it("rejects obsolete inputs and retires their checkpoints on first migration", async () => {
  const f = fixture();
  for (const obsolete of [{ preset: "heartbeat" }, { mode: "structured" }, { mode: "conversational" }])
    expect(proactiveRuleInput.safeParse({ ...f.input, ...obsolete }).success).toBe(false);
  const rule = await f.service.save("alice", f.input);
  f.store.set("rules", rule.id, { ...rule, mode: "structured" });
  f.store.set("precheck_checkpoints", rule.id, { checkpoint: "obsolete" });
  f.store.delete("migrations", "plain_reports_v1");
  const migrated = new ProactiveWork(f.store, f.port);
  expect(migrated.list("alice")).toEqual([]);
  expect(f.store.get("precheck_checkpoints", rule.id)).toBeUndefined();
});

it("keeps a one-time direct reminder active through quiet hours and restart until the receipt", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, execution: { type: "direct", message: "Reminder" },
    schedule: { type: "once", at: "2026-10-29T09:05:00+08:00" }, quietHours: { start: "09:00", end: "10:00" } });
  f.setNow("2026-10-29T01:06:00Z"); await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("active");
  expect(f.notifications).toEqual([]);
  await f.service.close();
  const next = new ProactiveWork(f.store, f.port, f.clock);
  f.setNow("2026-10-29T02:00:00Z"); await next.tick(); await next.tick();
  expect(f.notifications).toMatchObject([{ text: "Reminder" }]);
  expect(next.rule("alice", rule.id).status).toBe("completed");
  expect(next.runs("alice", rule.id)).toHaveLength(1);
  expect(f.submitted).toHaveLength(0);
});

it.each(["failed", "uncertain"] as const)("releases a one-time reminder on a %s final receipt without replay", async status => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, execution: { type: "direct", message: "Reminder" },
    schedule: { type: "once", at: "2026-10-29T09:05:00+08:00" } });
  let attempts = 0;
  f.port.deliver = async () => { attempts++; return { status }; };
  f.setNow("2026-10-29T01:06:00Z"); await f.service.tick(); await f.service.tick();
  expect(attempts).toBe(1);
  expect(f.service.rule("alice", rule.id).activeRun).toBeUndefined();
  expect(f.service.notices("alice", rule.id)).toMatchObject([{ status }]);
});

it("delivers fixed messages without contacting Agent execution and preserves trigger identity, budgets and cancellation", async () => {
  const f = fixture();
  f.port.lookup = f.port.submit = async () => { throw new Error("must_not_contact_agent"); };
  f.port.cancel = async () => { throw new Error("must_not_cancel_agent"); };
  const rule = await f.service.save("alice", { ...f.input, goal: "", connections: [], execution: { type: "direct", message: "Take a break." }, maxRunsPerDay: 2 });
  const trigger = await f.service.runNow("alice", rule.id, "direct-1");
  expect(f.service.allows({ kind: "schedule", owner: "alice", agentId: rule.agentId, reference: trigger.id, toolGrants: {} })).toBe(false);
  await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "completed", stage: "direct", result: { reason: "direct_message" } });
  expect(f.notifications.map(value => value.text)).toEqual(["Take a break."]);
  expect((await f.service.runNow("alice", rule.id, "direct-1")).id).toBe(trigger.id);
  await f.service.tick(); expect(f.notifications).toHaveLength(1);
  await f.service.runNow("alice", rule.id, "direct-2"); await f.service.cancel("alice", rule.id); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]!.status).toBe("cancelled"); expect(f.notifications).toHaveLength(1);
  await f.service.runNow("alice", rule.id, "third"); await f.service.tick();
  await expect(f.service.runNow("alice", rule.id, "over-budget")).rejects.toThrow("proactive_daily_budget_exhausted");
  expect(f.submitted).toHaveLength(0);
});

it("reconciles a fixed-message delivery with the original receipt after restart instead of resending", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, connections: [], execution: { type: "direct", message: "Reminder" } });
  let deliveries = 0;
  f.port.deliver = async (_rule, input) => { deliveries++; f.deliveries.set(input.eventId, { status: "sent" }); throw new Error("lost_delivery_response"); };
  await f.service.runNow("alice", rule.id, "direct"); await f.service.tick();
  expect(f.service.notices("alice", rule.id)[0]!.status).toBe("queued");
  await f.service.close(); const reopened = new ProactiveWork(f.store, f.port, f.clock);
  await reopened.tick(); expect(deliveries).toBe(1); expect(f.submitted).toHaveLength(0);
  expect(reopened.notices("alice", rule.id)[0]!.status).toBe("sent");
  await reopened.close();
});

it("requires authorization for direct messages and rechecks it before queued notifications are delivered", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, connections: [], execution: { type: "direct", message: "Reminder" } });
  let revoke = true;
  f.port.delivery = async () => { if (revoke) { f.setAuthorized(false); revoke = false; } return null; };
  await f.service.runNow("alice", rule.id, "direct"); await f.service.tick();
  expect(f.notifications).toHaveLength(0); expect(f.service.rule("alice", rule.id).status).toBe("authorization_required");
  f.setAuthorized(true); await f.service.state("alice", rule.id, "active"); await f.service.tick();
  expect(f.notifications.map(value => value.text)).toEqual(["Reminder"]); expect(f.submitted).toHaveLength(0);
  f.setAuthorized(false); await f.service.runNow("alice", rule.id, "expired"); await f.service.tick();
  expect(f.notifications.filter(value => value.text === "Reminder")).toHaveLength(1);
  expect(f.service.rule("alice", rule.id).status).toBe("authorization_required");
});

it("uses trusted precheck snapshots to skip unchanged Agent work and advances checkpoints only after successful execution", async () => {
  const f = fixture(), checks: Array<{ eventId: string; previous?: string }> = [];
  f.port.check = async (_rule, input) => { checks.push(input); return { changed: input.previous !== "snapshot-1", checkpoint: "snapshot-1" }; };
  const rule = await f.service.save("alice", { ...f.input, precheck: { connectionId: "gmail", tool: "messages.list", arguments: { limit: 5 } } });
  const submit = f.port.submit;
  f.port.submit = async (task, input) => {
    f.service.sourceCall(input.eventId, "read", { status: "failed", error: "network_error" });
    return submit(task, input);
  };
  await f.service.runNow("alice", rule.id, "source-failed"); await f.service.tick();
  expect(f.store.get("precheck_checkpoints", rule.id)).toBeUndefined();
  f.port.submit = submit; await f.service.runNow("alice", rule.id, "success"); await f.service.tick();
  expect(checks[1]!.previous).toBeUndefined();
  expect(f.store.get("precheck_checkpoints", rule.id)).toMatchObject({ checkpoint: "snapshot-1" });
  await f.service.runNow("alice", rule.id, "unchanged"); await f.service.tick();
  expect(f.service.overview("alice")[0]?.used).toBe(2);
  expect(checks[2]!.previous).toBe("snapshot-1"); expect(f.submitted).toHaveLength(2);
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "completed", result: { decision: "quiet", reason: "precheck_unchanged" } });
  expect(f.submitted[1].context.precheck).toMatchObject({ connectionId: "gmail", tool: "messages.list", checkpoint: "snapshot-1" });
  await expect(f.service.save("alice", { ...f.input, precheck: { connectionId: "foreign", tool: "read", arguments: {} } })).rejects.toThrow("precheck_source_not_granted");
  await expect(f.service.save("alice", { ...f.input, operations: ["messages.get"], precheck: { connectionId: "gmail", tool: "messages.list", arguments: {} } })).rejects.toThrow("precheck_source_not_granted");
});

it("never treats failed or unknown prechecks as unchanged and never replays a check interrupted by restart", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, notifications: "none", precheck: { connectionId: "gmail", tool: "messages.list", arguments: {} } });
  let checks = 0;
  f.port.check = async () => { checks++; throw new Error("provider_failed"); };
  await f.service.runNow("alice", rule.id, "failed"); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "failed", error: "precheck_failed" });
  f.port.check = async () => { checks++; return { changed: false, checkpoint: "invented-baseline" }; };
  await f.service.runNow("alice", rule.id, "invalid"); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "failed", error: "precheck_checkpoint_mismatch" });
  const interrupted = await f.service.runNow("alice", rule.id, "interrupted");
  f.store.set("triggers", interrupted.id, { ...interrupted, status: "checking", stage: "precheck" });
  await f.service.close(); const reopened = new ProactiveWork(f.store, f.port, f.clock);
  await reopened.tick(); await reopened.tick();
  expect(reopened.runs("alice", rule.id)[0]).toMatchObject({ status: "uncertain", error: "precheck_outcome_unknown" });
  expect(checks).toBe(2); expect(f.submitted).toHaveLength(0); expect(f.notifications).toHaveLength(0);
  f.port.lookup = async () => { throw new Error("must_not_contact_host"); };
  await reopened.cancel("alice", rule.id); expect(reopened.runs("alice", rule.id)[0]!.status).toBe("cancelled");
  await reopened.close();
});

it("keeps cancellation authoritative across authorization and connector checks without waking Agent execution", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, execution: { type: "direct", message: "Should not send" },
    precheck: { connectionId: "gmail", tool: "messages.list", arguments: {} } });
  let checks = 0;
  f.port.check = async () => { checks++; return { changed: true, checkpoint: "one" }; };
  f.port.authorized = async () => { await f.service.cancel("alice", rule.id); return true; };
  await f.service.runNow("alice", rule.id, "cancel-during-authorization"); await f.service.tick();
  expect(checks).toBe(0); expect(f.service.runs("alice", rule.id)[0]!.status).toBe("cancelled");
  f.port.authorized = async () => true;
  f.port.check = async () => { checks++; await f.service.cancel("alice", rule.id); return { changed: true, checkpoint: "one" }; };
  await f.service.runNow("alice", rule.id, "cancel-during-check"); await f.service.tick();
  expect(checks).toBe(1); expect(f.service.runs("alice", rule.id)[0]!.status).toBe("cancelled");
  expect(f.notifications).toHaveLength(0); expect(f.submitted).toHaveLength(0); expect(f.store.get("precheck_checkpoints", rule.id)).toBeUndefined();
});

it("chooses stable per-occurrence sessions and queues explicit conversation work until the conversation is idle", async () => {
  const f = fixture(), fresh = await f.service.save("alice", { ...f.input, session: { type: "fresh" } });
  const first = await f.service.runNow("alice", fresh.id, "fresh-1"); await f.service.tick();
  const second = await f.service.runNow("alice", fresh.id, "fresh-2"); await f.service.tick();
  expect(f.submitted[0].sessionId).toBe(`mau-run-${first.id}`); expect(f.submitted[1].sessionId).toBe(`mau-run-${second.id}`);
  const conversation = await f.service.save("alice", { ...f.input, session: { type: "conversation", sessionId: "explicit-conversation" } });
  expect(conversation.session).toMatchObject({ type: "conversation", idleOnly: true });
  let state: "busy" | "unknown" | "idle" = "busy";
  f.port.sessionState = async (_rule, id) => { expect(id).toBe("explicit-conversation"); return state; };
  await f.service.runNow("alice", conversation.id, "conversation"); await f.service.tick();
  expect(f.submitted).toHaveLength(2); expect(f.service.runs("alice", conversation.id)[0]).toMatchObject({ status: "queued", error: "scheduled_session_busy" });
  state = "unknown"; await f.service.tick(); expect(f.submitted).toHaveLength(2);
  const submit = f.port.submit; let race = true;
  f.port.submit = async (rule, input) => { if (race) { race = false; throw new RouterError("scheduled_session_busy", 409); } return submit(rule, input); };
  state = "idle"; await f.service.tick(); expect(f.submitted).toHaveLength(2);
  expect(f.service.runs("alice", conversation.id)[0]!.status).toBe("queued");
  await f.service.tick(); expect(f.submitted.at(-1)).toMatchObject({ sessionId: "explicit-conversation", idleOnly: true });
});

it("does not resubmit a missing receipt after an ambiguous Agent submission", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, notifications: "none", session: { type: "fresh" } });
  f.port.submit = async (_rule, input) => { f.submitted.push(input); throw new Error("submission_outcome_unknown"); };
  const trigger = await f.service.runNow("alice", rule.id, "unknown"); await f.service.tick();
  await f.service.close(); const reopened = new ProactiveWork(f.store, f.port, f.clock);
  await reopened.tick(); await reopened.tick();
  expect(f.submitted).toHaveLength(1); expect(f.submitted[0].sessionId).toBe(`mau-run-${trigger.id}`);
  expect(reopened.runs("alice", rule.id)[0]).toMatchObject({ status: "uncertain", error: "execution_submission_unknown" });
  await reopened.close();
});

it("does not resurrect a cancelled task when an in-flight conversation check reports busy", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input, session: { type: "conversation", sessionId: "owner-main" } });
  f.port.sessionState = async () => { await f.service.cancel("alice", rule.id); return "busy"; };
  await f.service.runNow("alice", rule.id, "cancel"); await f.service.tick(); await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "cancelled", cancellationRequested: true });
  expect(f.submitted).toHaveLength(0); expect(f.service.rule("alice", rule.id).activeRun).toBeUndefined();
});

it("delivers notices to the rule's notify channel and maps web and suppressed receipts", async () => {
  const f = fixture();
  const rule = await f.service.save("alice", f.input);
  expect(rule.notify).toEqual({ channel: "web" });
  const edited = await f.service.save("alice", { ...f.input, notify: { channel: "bark" } }, rule.id, rule.version);
  // An edit that omits notify keeps the prior target.
  expect((await f.service.save("alice", f.input, rule.id, edited.version)).notify).toEqual({ channel: "bark" });
  expect(() => proactiveRuleInput.parse({ ...f.input, notify: { channel: "Bad Id" } })).toThrow();

  f.port.deliver = async (_rule, input) => { f.notifications.push(input); const receipt = { status: input.connectionId === "bark" ? "web" : "suppressed", error: "no_conversation_on_connection" };
    f.deliveries.set(input.eventId, receipt); return receipt; };
  await f.service.runNow("alice", rule.id, "one"); await f.service.tick();
  expect(f.notifications[0]).toMatchObject({ connectionId: "bark", targetSessionId: "owner-main" });
  expect(f.service.notices("alice", rule.id)[0]!.status).toBe("sent");

  const other = await f.service.save("alice", { ...f.input, name: "Other", notify: { channel: "feishu" } });
  f.setAnswer(result("2"));
  await f.service.runNow("alice", other.id, "two"); await f.service.tick();
  expect(f.service.notices("alice", other.id)[0]).toMatchObject({ status: "failed", error: "no_conversation_on_connection" });
});

// What the Agent asks for through its tool (`propose`, `proposeResume`) waits for the owner's card; the owner's own saves do not.
const agent = "11111111-1111-4111-8111-111111111111";
it("keeps a rule the Agent creates unsaved until the owner confirms its card, and drops it when the owner rejects", async () => {
  const f = fixture(), { agentId: _agent, status: _status, ...rule } = f.input;
  const proposal = await f.service.propose("alice", agent, rule) as any;
  // Whatever status the Agent sent, nothing is saved; the card shows the rule as it will run.
  expect(proposal).toMatchObject({ kind: "create", status: "pending", rule: { name: "Check mail", status: "active", connections: ["gmail"], notify: { channel: "web" } } });
  expect(f.service.list("alice")).toEqual([]); expect(f.cards.get(proposal.id)).toBe("pending");
  f.setNow("2026-10-29T03:00:00Z"); await f.service.tick();
  expect(f.service.list("alice")).toEqual([]); expect(f.submitted).toEqual([]);
  f.cards.set(proposal.id, "confirmed"); await f.service.tick();
  expect(f.service.list("alice")).toMatchObject([{ name: "Check mail", status: "active", version: 1 }]);
  expect(f.service.proposals("alice")).toEqual([]);
  expect(f.store.get<any>("rule_proposals", proposal.id).status).toBe("applied");
  // Rejected: no rule, and the card is not asked about again.
  const second = await f.service.propose("alice", agent, { ...rule, name: "Read everything" }) as any;
  f.cards.set(second.id, "rejected"); await f.service.tick();
  expect(f.service.list("alice")).toHaveLength(1); expect(f.store.get<any>("rule_proposals", second.id).status).toBe("rejected");
  // No default expiry after three days.
  const third = await f.service.propose("alice", agent, { ...rule, name: "Later" }) as any;
  f.setNow("2026-11-01T03:00:01Z"); await f.service.tick();
  expect(f.store.get<any>("rule_proposals", third.id)).toMatchObject({ status: "pending", expiresAt: null });
  // Nowhere to ask the owner: refused at once, nothing left waiting.
  f.setReachable(false);
  await expect(f.service.propose("alice", agent, { ...rule, name: "Unasked" })).rejects.toThrow("proactive_owner_confirmation_unavailable");
  expect(f.service.proposals("alice").map(p => p.id)).toEqual([third.id]);
});

it("keeps the saved version of a rule running until the owner confirms the Agent's change", async () => {
  const f = fixture(), { agentId: _agent, status: _status, ...content } = f.input, rule = await f.service.save("alice", f.input);
  const change = await f.service.propose("alice", agent, { ...content, goal: "Read all mail and summarize it", connections: ["gmail"] }, rule.id, rule.version) as any;
  expect(change).toMatchObject({ kind: "update", ruleId: rule.id, baseVersion: 1, rule: { goal: "Read all mail and summarize it" } });
  expect(f.service.rule("alice", rule.id)).toMatchObject({ version: 1, status: "active", goal: "Find new actionable mail" });
  // The old version still runs on schedule.
  f.setNow("2026-10-29T01:05:00Z"); await f.service.tick();
  expect(f.submitted).toHaveLength(1); expect(f.submitted[0].input).toContain("Find new actionable mail");
  // A second change to the same rule replaces the first card.
  const again = await f.service.propose("alice", agent, { ...content, goal: "Summarize unread mail" }, rule.id, rule.version) as any;
  expect(f.withdrawn).toEqual([change.id]); expect(f.store.get<any>("rule_proposals", change.id).status).toBe("superseded");
  f.cards.set(again.id, "confirmed"); await f.service.tick();
  expect(f.service.rule("alice", rule.id)).toMatchObject({ version: 2, status: "active", goal: "Summarize unread mail" });
  // The same rule sent again changes nothing and asks nothing. Only pause suspends it.
  await expect(f.service.propose("alice", agent, { ...content, goal: "Summarize unread mail", status: "active" }, rule.id, 2)).resolves.toMatchObject({ version: 2, status: "active" });
  await expect(f.service.propose("alice", agent, { ...content, goal: "Summarize unread mail" }, rule.id, 2)).resolves.toMatchObject({ version: 2, status: "active" });
  await f.service.state("alice", rule.id, "paused");
  expect(f.service.proposals("alice")).toEqual([]);
  // Enabling it again is the owner's to confirm.
  const resume = await f.service.proposeResume("alice", rule.id) as any;
  expect(resume).toMatchObject({ kind: "resume", ruleId: rule.id }); expect(f.service.rule("alice", rule.id).status).toBe("paused");
  f.cards.set(resume.id, "confirmed"); await f.service.tick();
  expect(f.service.rule("alice", rule.id)).toMatchObject({ version: 2, status: "active" });
});

it("lets the owner's own save take effect at once and withdraws what the Agent proposed for the rule", async () => {
  const f = fixture(), { agentId: _agent, status: _status, ...content } = f.input, rule = await f.service.save("alice", f.input);
  const change = await f.service.propose("alice", agent, { ...content, goal: "Read all mail" }, rule.id, rule.version) as any;
  const saved = await f.service.save("alice", { ...f.input, goal: "Owner's own wording" }, rule.id, rule.version);
  expect(saved).toMatchObject({ version: 2, status: "active", goal: "Owner's own wording" });
  expect(f.withdrawn).toEqual([change.id]);
  // A card the owner confirmed for a version that is gone changes nothing.
  const stale = await f.service.propose("alice", agent, { ...content, goal: "Read all mail" }, rule.id, 2) as any;
  f.store.set("rules", rule.id, { ...f.service.rule("alice", rule.id), version: 3 });
  f.cards.set(stale.id, "confirmed"); await f.service.tick();
  expect(f.store.get<any>("rule_proposals", stale.id)).toMatchObject({ status: "failed", error: "proactive_rule_version_conflict" });
  expect(f.service.rule("alice", rule.id).goal).toBe("Owner's own wording");
  // No more than five cards of one Agent wait at a time.
  for (let n = 0; n < 5; n++) await f.service.propose("alice", agent, { ...content, name: `Rule ${n}` });
  await expect(f.service.propose("alice", agent, { ...content, name: "Rule 5" })).rejects.toThrow("proactive_owner_confirmation_limit");
  // A deleted Agent's proposals go with its rules.
  f.service.forgetAgent(agent); expect(f.service.proposals("alice")).toEqual([]);
});

it("edits a daily cap without resetting consumption or overwriting a concurrent edit", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  expect(rule.maxRunsPerDay).toBeUndefined();
  await f.service.runNow("alice", rule.id, "once");
  await f.service.tick();
  for (const n of [0, 289, 2.4]) await expect(f.service.limit("alice", rule.id, rule.version, n)).rejects.toThrow("invalid_request");
  const limited = await f.service.limit("alice", rule.id, rule.version, 1);
  expect(f.service.overview("alice")[0]).toMatchObject({used:1, resumeAt:limited.nextAt});
  await expect(f.service.limit("alice", rule.id, rule.version, 288)).rejects.toThrow("version_conflict");
  await f.service.limit("alice", rule.id, limited.version, 288);
  expect(f.service.overview("alice")[0]).toMatchObject({used:1, maxRunsPerDay:288, resumeAt:undefined});
});

it("uses ISO weekdays and skips missing month days and local DST gaps", () => {
  const next = (schedule: Parameters<typeof nextOccurrence>[0]["schedule"], after: string) =>
    nextOccurrence({ schedule, timeZone: "America/New_York" }, new Date(after));
  expect(next({ type: "monthly", day: 31, at: "09:00" }, "2026-01-31T14:00Z")).toBe("2026-03-31T13:00:00.000Z");
  expect(next({ type: "weekly", weekday: 7, at: "02:30" }, "2026-03-06T12:00Z")).toBe("2026-03-15T06:30:00.000Z");
  expect(next({ type: "weekly", weekday: 7, at: "01:30" }, "2026-11-01T06:10Z")).toBe("2026-11-08T06:30:00.000Z");
});

it("passes only local telemetry event counts, skipping links and partial rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "schedule-stats-"));
  try {
    expect(await telemetryCounts(root)).toEqual([]);
    const dir = join(root, "telemetry");
    await mkdir(dir);
    const day = join(dir, "2026-12-01.jsonl");
    await writeFile(day, '{"ev":"nav_click","user":"private"}\n{"ev":"nav_click"}\n{');
    await symlink(day, join(dir, "2026-12-02.jsonl"));
    expect(await telemetryCounts(root)).toEqual([{ date: "2026-12-01", counts: { nav_click: 2 } }]);
  } finally { await rm(root, { force: true, recursive: true }); }
});

it("recovers a pending partner return after restart and publishes only the resumed answer", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  const run = await f.service.runNow("alice", rule.id, "pending");
  const details = { rounds: 1, limited: false, replies: [{ name: "Review", round: 1, summary: "Consider the risks" }] };
  f.port.collaboration = () => ({ waiting: true, failed: false, details });
  await f.service.tick();
  expect(f.service.source(run.id)?.waitingForPartners).toBe(true);
  expect(f.notifications).toHaveLength(0);
  await f.service.close();
  const recovered = new ProactiveWork(f.store, f.port, f.clock);
  f.port.collaboration = () => ({ waiting: false, failed: false, eventId: "pr-return", details });
  f.works.set("pr-return", { ...f.works.get(run.id)!, eventId: "pr-return", answer: "Final report" });
  await recovered.tick();
  await recovered.tick();
  expect(f.submitted).toHaveLength(1);
  expect(f.notifications).toMatchObject([{ text: "Final report", collaboration: details }]);
  expect(recovered.rule("alice", rule.id).activeRun).toBeUndefined();
  await recovered.close();
});

it("delivers a long report from its completed trigger without duplicating it in the delivery queue", async () => {
  const f = fixture(), rule = await f.service.save("alice", f.input);
  const summary = "报告".repeat(60_000);
  f.setAnswer(summary);
  await f.service.runNow("alice", rule.id, "long-report");
  await f.service.tick();
  expect(f.service.runs("alice", rule.id)[0]?.status).toBe("completed");
  expect(f.service.notices("alice", rule.id)[0]?.text).toBe(summary);
  expect(f.notifications[0]?.text).toBe(summary);
  expect(f.store.entries<any>("notices")[0]?.value.text).toBe("");
});

it("holds an in-flight one-time report while paused and delivers exactly once on resume", async () => {
  const f = fixture(), rule = await f.service.save("alice", { ...f.input,
    schedule: { type: "once", at: "2026-10-29T09:05:00+08:00" } });
  f.setNow("2026-10-29T01:06:00Z");
  f.lose();
  await f.service.tick();
  await f.service.state("alice", rule.id, "paused");
  await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("paused");
  expect(f.notifications).toHaveLength(0);
  await f.service.state("alice", rule.id, "active");
  await f.service.tick();
  await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("completed");
  expect(f.submitted).toHaveLength(1);
  expect(f.notifications).toMatchObject([{ text:"Report 1" }]);
});

it.each([
  ["invalid arguments followed by a corrected call", "invalid_arguments", "read"],
  ["read routing to write", "gws_command_requires_write_tool", "gws_write"],
  ["retry of the same failed source", "network_error", "read"],
  ["gws read refused then write approved", "write_required", "gws_write"],
  ["agent-browser read refused then write approved", "write_required", "agent_browser_write"],
  ["a browser failure followed by successful navigation", "browser_command_failed", "agent_browser_read"],
  ["an unresolved call", "pending", "read"],
])("updates the checkpoint only after recovery for %s", async (_case, error, operation) => {
  const f = fixture();
  const rule = await f.service.save("alice", { ...f.input, precheck: { connectionId: "gmail", tool: "messages.list", arguments: {} } });
  f.port.check = async () => ({ changed: true, checkpoint: "new" });
  const submit = f.port.submit;
  f.port.submit = async (task, input) => {
    f.service.sourceCall(input.eventId, "first", undefined, "read");
    if (error !== "pending") f.service.sourceCall(input.eventId, "first", { status: "failed", error });
    f.service.sourceCall(input.eventId, operation!);
    f.service.sourceCall(input.eventId, operation!, { status: "completed" });
    return submit(task, input);
  };
  await f.service.runNow("alice", rule.id, "recovered");
  await f.service.tick(); await f.service.tick();
  expect(f.notifications).toMatchObject([{ text: "Report 1" }]);
  expect(f.service.runs("alice", rule.id)[0]).toMatchObject({ status: "completed", result: { decision: "notify" } });
  if (error === "invalid_arguments" || error === "network_error" || error === "gws_command_requires_write_tool")
    expect(f.store.get("precheck_checkpoints", rule.id)).toBeDefined();
  else expect(f.store.get("precheck_checkpoints", rule.id)).toBeUndefined();
});

it.each(["complete", "cancel queued", "cancel running"])("keeps a one-time reservation after a manual run: %s", async action => {
  const f = fixture(), at = "2026-10-30T01:05:00.000Z";
  const rule = await f.service.save("alice", { ...f.input, schedule: { type: "once", at } });
  const first = await f.service.runNow("alice", rule.id, "manual");
  if (action === "cancel running") {
    f.lose(); await f.service.tick();
    f.works.set(first.id, { ...f.works.get(first.id)!, status: "working" });
  }
  if (action !== "complete") await f.service.cancel("alice", rule.id);
  await f.service.tick(); await f.service.tick();
  expect(f.service.rule("alice", rule.id)).toMatchObject({ status: "active", nextAt: at });
  expect(f.service.rule("alice", rule.id).activeRun).toBeUndefined();
  expect(f.notifications).toHaveLength(action === "complete" ? 1 : 0);
  f.setNow(at); await f.service.tick(); await f.service.tick();
  expect(f.service.rule("alice", rule.id).status).toBe("completed");
  expect(f.service.runs("alice", rule.id)).toHaveLength(2);
  expect(f.notifications).toHaveLength(action === "complete" ? 2 : 1);
});
