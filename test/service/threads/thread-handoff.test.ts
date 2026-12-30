import { afterEach, expect, it, vi } from "vitest";
import { partnersFixture } from "../../fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const task = "Run five variants, five samples each.";
const move = { open: { title: "Variants", progress: "Submitted codes 1-4, receipt Q7." } };
const fork = { open: { ...move.open, context: "fork" } };
const extra = "Add five unchanged controls.";

it.each([
  [ "default", {}, false ],
  [ "fresh", { context: "fresh", quote: 1 }, false ],
  [ "quote", { context: "quote" }, true ],
] as const)("opens %s without forking a capable kernel", async (_, options, quoted) => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, "Private earlier request");
  end(await f.turnOf(id), "Earlier answer");
  await f.until(async () => (await f.answers(id)).length === 1, "answer");
  await f.until(async () => { return !f.store(s => s.entriesByStatus("employee_completed_turns", ["queued"]).length); }, "recorded");
  await f.say(id, task);
  const source = await f.turnOf(id, 1);
  expect(await source.call("threads", { open: { ...move.open, context: "unknown" } })).toMatchObject({ isError: true });
  expect(await source.call("threads", { open: { ...move.open, ...options } })).toMatchObject({ status: "opened" });
  end(source);
  const job = await f.turnOf(id, 2);
  expect(f.forks).toHaveLength(0);
  expect(job.body.sessionId).not.toEqual(source.body.sessionId);
  expect(job.text).toContain(task);
  expect(job.text).toContain("receipt Q7");
  expect(job.text.includes("Private earlier request")).toBe(quoted);
  expect(job.text.includes("Earlier answer")).toBe(quoted);
  end(job);
}, 45_000);

it("forks once after the tool result, keeps main free, and routes only explicit updates into the running task", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const first = await f.turnOf(id), opened = await first.call("threads", fork);
  expect(first.body.context).toBeUndefined();
  expect(first.body.instructions).toContain("threads(open=");
  expect(await first.call("threads", fork)).toMatchObject({ session: opened.session });
  expect(f.forks).toHaveLength(0);
  end(first, "Moved");
  const job = await f.turnOf(id, 1);
  expect(job.text).toContain("receipt Q7");
  expect(job.body.instructions).toEqual(first.body.instructions);
  expect(job.body.context).toBeUndefined();
  expect(job.text).toContain("You are now in the task thread");
  expect(f.forks).toHaveLength(1);
  expect(job.body.tools).toEqual(first.body.tools);
  await f.say(id, "What is 3 + 4?");
  const main = await f.turnOf(id, 2);
  expect(main.body.sessionId).toEqual(first.body.sessionId);
  expect(main.body.context).toBeUndefined();
  expect(main.body.instructions).toEqual(first.body.instructions);
  expect(await main.call("threads", { status: opened.session })).toMatchObject({ status: "running" });
  expect(f.steers).toEqual([]);
  end(main, "7");
  await f.say(id, extra);
  const correction = await f.turnOf(id, 3);
  const steer = () => correction.call("threads", { steer: opened.session });
  expect(await correction.call("threads", { steer: opened.session, text: "fake" })).toMatchObject({ isError: true });
  expect(await correction.call("threads", { steer: "not-mine" })).toMatchObject({ isError: true });
  expect(await steer()).toMatchObject({ status: "steered" });
  expect(await steer()).toMatchObject({ status: "steered" });
  expect(f.steers).toEqual([{ runId: job.runId, input: `From the main conversation, the owner said: "${extra}"` }]);
  expect((await f.thread(id, opened.session)).filter(e => e.kind === "message" && e.text === extra)).toHaveLength(1);
  end(correction, "Added");
  await f.until(async () => (await f.answers(id)).includes("Added"), "main free");
  end(job, "30 planned.");
  await f.until(async () => (await f.thread(id, opened.session)).some(e => e.kind === "message" && e.text === "30 planned."), "task result");
  expect(await f.answers(id)).toEqual(["Moved", "7", "Added"]);
}, 60_000);

it("keeps the combined calls usable for a conversation that still has its pre-split catalog", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const source = await f.turnOf(id);
  expect(await source.call("partners", { action: "thread", ...move.open })).toMatchObject({ error: "partners_invalid_input" });
  const opened = await source.call("threads", move);
  expect(opened).toMatchObject({ status: "opened", title: move.open.title });
  end(source, "Moved");
  const job = await f.turnOf(id, 1);
  expect(job.body.tools.map((tool: { name: string }) => tool.name)).toContain("threads");
  expect(await job.call("threads", { rename: "Updated" })).toMatchObject({ status: "renamed", session: opened.session });
  await f.say(id, extra);
  const main = await f.turnOf(id, 2);
  expect(await main.call("threads", { status: opened.session })).toMatchObject({ status: "running", title: "Updated" });
  expect(await main.call("threads", { steer: opened.session })).toMatchObject({ status: "steered" });
  end(main); end(job);
}, 60_000);

it("queues once in the same session on unsupported steering and when idle", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  f.native.steerError = "turn_not_running";
  await f.say(id, task);
  const source = await f.turnOf(id), { session } = await source.call("threads", move);
  end(source);
  const job = await f.turnOf(id, 1);
  await f.say(id, extra);
  const main = await f.turnOf(id, 2);
  for (let n = 0; n < 2; n++) expect(await main.call("threads", { steer: session })).toMatchObject({ status: "queued" });
  expect(f.turns).toHaveLength(3);
  end(job); end(main);
  const next = await f.turnOf(id, 3);
  expect(next.body.sessionId).toBe(job.body.sessionId);
  expect(next.text).toBe(`From the main conversation, the owner said: "${extra}"`);
  end(next, "Controls ready.");
  await f.until(async () => (await f.thread(id, session)).some(e => e.kind === "message" && e.text === "Controls ready."), "idle");
  await f.say(id, "Compare them");
  const follow = await f.turnOf(id, 4);
  expect(await follow.call("threads", { steer: session })).toMatchObject({ status: "queued" });
  const idle = await f.turnOf(id, 5);
  expect(idle.body.sessionId).toBe(job.body.sessionId);
  expect(idle.text).toBe('From the main conversation, the owner said: "Compare them"');
  expect(f.forks).toHaveLength(0);
  end(idle); end(follow);
}, 60_000);

it("forwards a roster change during handoff once, independently of the main conversation", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const source = await f.turnOf(id);
  expect(source.body.context).toBeUndefined();
  expect(await source.call("partners", { recruit: { name: "data", duty: "Check experiment results" } }))
    .toMatchObject({ status: "recruited" });
  const { session } = await source.call("threads", move);
  end(source);
  const job = await f.turnOf(id, 1);
  expect(job.told.partners).toContain("- data:");
  expect(Object.keys(job.told)).toEqual(["partners"]);
  end(job, "Ready");
  await f.until(async () => (await f.thread(id, session)).some(e => e.kind === "message" && e.text === "Ready"), "idle");
  await f.say(id, extra);
  const main = await f.turnOf(id, 2);
  expect(main.told.partners).toBe(job.told.partners);
  await main.call("threads", { steer: session });
  const next = await f.turnOf(id, 3);
  expect(next.body.context).toBeUndefined();
  end(next); end(main);
}, 60_000);

it("a kernel without fork receives the original, in-turn supplements and receipt", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  f.native.onFork = async () => Response.json({ error: "native_session_fork_unsupported" }, { status: 500 });
  await f.say(id, task);
  const source = await f.turnOf(id), admission = await f.admission(source);
  await f.web().steer(f.chat(id), admission.reference, extra);
  const { session } = await source.call("threads", fork);
  end(source);
  const job = await f.turnOf(id, 1);
  expect(job.text).toContain(task);
  expect(job.text).toContain(extra);
  expect(job.text).toContain("receipt Q7");
  expect(job.text).toContain("session_search");
  expect(job.body.context).toBeUndefined();
  expect(job.text).toContain("first turn of the thread");
  expect(job.text).not.toContain("This title was auto-generated");
  expect((await f.thread(id, session)).length).toBeGreaterThan(0);
  end(job);
}, 45_000);

it("does not start a second execution after an uncertain native fork", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  f.native.onFork = async () => Response.json({ error: "unavailable" }, { status: 502 });
  await f.say(id, task);
  const source = await f.turnOf(id);
  await source.call("threads", fork);
  end(source);
  await f.until(async () => f.forks.length === 1 && (await f.events(id)).some(e => e.kind === "notice" && e.text.includes("未能确认交接")), "failure visible");
  expect(f.turns).toHaveLength(1);
  await f.say(id, "New topic");
  const next = await f.turnOf(id, 1);
  expect(next.body.sessionId).toBe(source.body.sessionId);
  expect(f.forks).toHaveLength(1);
  end(next);
}, 45_000);

it("discards a reserved handoff when the owner cancels the source turn", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const source = await f.turnOf(id);
  await source.call("threads", move);
  f.runs.get(source.runId)!.record.status = "cancelled";
  end(source);
  await f.say(id, "Start over");
  const next = await f.turnOf(id, 1);
  expect(next.text).toBe("Start over");
  expect(next.body.sessionId).toBe(source.body.sessionId);
  expect(f.forks).toHaveLength(0);
  end(next);
}, 45_000);

it("forks before the next main message can change the source conversation", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  const release = Promise.withResolvers<void>();
  f.native.onFork = async req => {
    await release.promise;
    return Response.json({ sessionId: req.targetSessionId, nativeSessionId: "child" });
  };
  await f.say(id, task);
  const source = await f.turnOf(id);
  await source.call("threads", fork);
  end(source);
  await f.until(async () => f.forks.length === 1, "fork started");
  try {
    await f.say(id, "Unrelated question");
    expect(f.turns).toHaveLength(1);
  } finally { release.resolve(); }
  await f.turnOf(id, 2);
  const thread = f.turns.find(t => t.body.sessionId !== source.body.sessionId)!;
  const main = f.turns.find(t => t.text === "Unrelated question")!;
  expect(thread.text).not.toContain("Unrelated question");
  expect(main.body.sessionId).toBe(source.body.sessionId);
  end(thread); end(main);
}, 45_000);

it("keeps an active Agy prompt running and schedules its correction exactly once", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000, runtime: { kernel: "agy" }, profile: { kernel: "agy" }, hostConfigRuntimes: [{ id: "personal", kernel: "agy", cwd: "/home/user/workspace" }] });
  const end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const source = await f.turnOf(id), { session } = await source.call("threads", move);
  end(source);
  const job = await f.turnOf(id, 1);
  await f.say(id, extra);
  const correction = await f.turnOf(id, 2);
  // The Host, not a kernel-name check in Mau, reports the negotiated capability.
  f.native.steerError = "native_steering_unsupported";
  expect(await correction.call("threads", { steer: session })).toMatchObject({ status: "queued" });
  expect(f.steers).toHaveLength(0);
  end(job); end(correction);
  const next = await f.turnOf(id, 3);
  expect(next.body.sessionId).toBe(job.body.sessionId);
  expect(next.text).toBe(`From the main conversation, the owner said: "${extra}"`);
  end(next);
}, 45_000);

it("reports an unconfirmed first submission without running the job again", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, task);
  const source = await f.turnOf(id);
  await source.call("threads", fork);
  const work = (await f.service.runtime(id)).extension!.sessions!;
  const submit = vi.spyOn(work, "submit").mockRejectedValueOnce(new Error("lost acknowledgement"));
  end(source);
  await f.until(async () => (await f.events(id)).some(e => e.kind === "notice" && e.text.includes("未能确认交接")), "failure visible");
  expect(f.forks).toHaveLength(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(f.turns).toHaveLength(1);
}, 45_000);

it("avoids a shared Hermes tool connection and keeps a checkpoint even at the input limit", async () => {
  const kernel = "hermes";
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000, runtime: { kernel }, profile: { kernel },
    hostConfigRuntimes: [{ id: "personal", kernel, cwd: "/home/user/workspace" }] });
  const end = f.hold(), id = f.agent.id;
  const long = "文".repeat(8000);
  await f.say(id, long);
  const source = await f.turnOf(id);
  const { session } = await source.call("threads", fork);
  end(source);
  const job = await f.turnOf(id, 1);
  expect(f.forks).toHaveLength(0);
  expect(job.text).toContain(long);
  expect(job.text).toContain("receipt Q7");
  expect((await f.thread(id, session)).find(e => e.kind === "message")).toMatchObject({ display: { threadOpening: { asked: long } } });
  end(job);
}, 45_000);
