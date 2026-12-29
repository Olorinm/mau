import { afterEach, expect, it, vi } from "vitest";
import { LocalRestart } from "../../../src/local-restart.js";
import { DurableStore } from "../../../src/store.js";
import { partnersFixture } from "../../fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

async function setup(handoff = false) {
  const f = await partnersFixture(cleanup), end = f.hold();
  const owner = "@alice:example.test", agentId = f.agent.id, path = `/agents/${agentId}/sessions`;
  const { id } = (await f.api(path, { key: "restart", text: "Restart after replying" })).data;
  const turn = await f.turnOf(agentId);
  const store = new DurableStore(":memory:", "test"), stop = vi.fn();
  const ledgers = () => [f.service.hubs.hub(owner).resolve(`dm:${agentId}`)];
  const service = { handoff: () => handoff, pid: 101, expected: () => "new-build", stop, probe: async () => ({ healthy: true, buildId: "new-build" }) };
  const first = new LocalRestart(store, service, ledgers);
  cleanup.push(() => { first.close(); store.close(); });
  const notices = async () => (await f.thread(agentId, id)).filter(item => item.kind === "notice");
  return { f, id, owner, stop, first, notices, finish: () => end(turn, "Restart scheduled"),
    boot: (buildId = "new-build") => new LocalRestart(store, { ...service, pid: 102, probe: async () => ({ healthy: true, buildId }) }, ledgers) };
}

it("waits for the initiating reply, confirms the new build once in that thread and never repeats the turn", async () => {
  const { f, id, owner, stop, first, finish, notices, boot } = await setup(true);
  expect(() => first.request(owner, 42, true)).toThrow("launch_agent_changed");
  expect(first.pending).toBe(false);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const plan = first.request(owner, 101, true);
  expect(first.pending).toBe(true);
  expect(plan.status).toBe("scheduled");
  expect(first.request(owner, 101, true).id).toBe(plan.id);
  vi.advanceTimersByTime(1_700);
  expect(stop).not.toHaveBeenCalled();
  finish();
  await f.until(() => { vi.advanceTimersByTime(750); return stop.mock.calls.length; }, "restart after idle");
  vi.useRealTimers();
  expect((await f.thread(f.agent.id, id)).some(e => e.kind === "message" && e.text === "Restart scheduled")).toBe(true);
  expect(first.pending).toBe(false);
  expect(await boot().ready()).toMatchObject({ verified: true, id: plan.id });
  expect(await boot().ready()).toBeUndefined();
  expect(boot().receipt(owner, plan.id)).toMatchObject({ status: "verified", id: plan.id });
  expect(boot().receipt("bob", plan.id)).toBeUndefined();
  expect(await notices()).toMatchObject([{ text: expect.stringContaining("new-build") }]);
  expect(await f.events(f.agent.id)).toEqual([]);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(f.turns).toHaveLength(1);
}, 30_000);

it("never credits another build and never issues a second restart on recovery", async () => {
  const { f, owner, stop, first, finish, notices, boot } = await setup(true);
  first.request(owner, 101, true);
  finish();
  await f.until(() => stop.mock.calls.length, "restart requested");
  expect(await boot("different-build").ready()).toMatchObject({ verified: false });
  expect(await notices()).toMatchObject([{ text: expect.stringContaining("未能确认") }]);
  expect(stop).toHaveBeenCalledTimes(1);
});

it("does not put an unrelated terminal restart into a busy partner's conversation", async () => {
  const { owner, first, finish, notices, boot } = await setup();
  first.request(owner, 101, false);
  first.close();
  expect(await boot().ready()).toMatchObject({ verified: false });
  expect(await notices()).toEqual([]);
  finish();
});

it("keeps the web receipt after a drain timeout without posting to a conversation", async () => {
  const {owner, first, stop, finish} = await setup();
  vi.useFakeTimers({toFake:["Date","setInterval","clearInterval"]});
  const plan = first.request(owner, 101, false);
  expect(first.receipt(owner)?.status).toBe("waiting");
  vi.advanceTimersByTime(300_000);
  expect(first.receipt(owner)).toMatchObject({ id: plan.id, status: "timeout" });
  expect(stop).not.toHaveBeenCalled();
  vi.useRealTimers();
  finish();
});

it.each([true, false])("verifies the loaded server independently of the matching web build (%s)", async match => {
  vi.useFakeTimers();
  const store = new DurableStore(":memory:", "test");
  const service = { pid: 1, expected: () => "same-web", sourceTarget: () => ({ buildId: "next", builtAt: "" }),
    stop: vi.fn(), probe: async () => ({ healthy: true, buildId: "same-web", serverBuildId: match ? "next" : "old" }) };
  const restart = new LocalRestart(store, service, () => []);
  cleanup.push(() => { restart.close(); store.close(); });
  restart.request("alice", 1, false);
  vi.advanceTimersByTime(1600);
  expect(service.stop).toHaveBeenCalledOnce();
  const next = new LocalRestart(store, { ...service, pid: 2 }, () => []);
  expect(await next.ready()).toMatchObject({ verified: match });
});

it("does not stop for a superseded source build", () => {
  vi.useFakeTimers();
  const store = new DurableStore(":memory:", "test");
  let buildId = "one";
  const service = { pid: 1, expected: () => null, sourceTarget: () => ({ buildId, builtAt: "" }),
    stop: vi.fn(), probe: async () => ({ healthy: true, buildId: null }) };
  const restart = new LocalRestart(store, service, () => []);
  cleanup.push(() => { restart.close(); store.close(); });
  expect(() => restart.request("alice", 1, false, undefined, "stale")).toThrow("source_build_changed");
  restart.request("alice", 1, false, undefined, "one");
  buildId = "two";
  vi.advanceTimersByTime(1600);
  expect(service.stop).not.toHaveBeenCalled();
  expect(restart.receipt("alice")?.status).toBe("failed");
});

it.each([false, true])("only skips the operator drain when the provider supports handoff (%s)", async capable => {
  const { owner, first, finish, stop } = await setup(capable);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  expect(first.request(owner, 101, false).status).toBe(capable ? "restarting" : "scheduled");
  vi.advanceTimersByTime(1_700);
  expect(stop).toHaveBeenCalledTimes(capable ? 1 : 0);
  vi.useRealTimers();
  finish();
});
