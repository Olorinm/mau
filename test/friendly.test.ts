import { afterEach, expect, it, vi } from "vitest";
import { alice } from "./fixtures/mau.js";
import { partnersFixture } from "./fixtures/partners.js";
import { aliceToken, builtCli, edgeProxy } from "./fixtures/edge.js";
import { assign, matchModel } from "../src/starter-teams.js";
import { PartnerSessions, visibleThread } from "../src/partner-sessions.js";
import { preferences } from "../src/preferences.js";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const starter = { template: "starter", key: "initial" };
it("plans only real partners, tries the intended kernels first and checks live model IDs", () => {
  expect(assign(["codex"]).map((s) => s.role + ":" + s.state)).toEqual([
    "leader:fallback",
    "advisor:waiting",
    "engineer:active",
  ]);
  expect(assign(["agy", "codex"]).map((s) => s.kernel)).toEqual(["agy", "agy", "codex"]);
  expect(assign(["codex", "agy", "claude"]).map((s) => s.kernel)).toEqual(["agy", "claude", "codex"]);
  expect(matchModel(["gemini-4-neon", "gemini-4-*"], [{ id: "gemini-4-test", label: "Test", efforts: [] }])?.id).toBe(
    "gemini-4-test",
  );
});
it("uses owner-specific cold and sidebar thresholds, rejects stale versions and does not enable bypass via API", async () => {
  const f = await partnersFixture(cleanup);
  const patch = (changes: Record<string, unknown>, version = 0) =>
    f.api("/preferences", { version, changes }, "alice", undefined, "PATCH");
  expect((await patch({ "ui.fontSize": "huge" })).status).toBe(400);
  expect((await patch({ "partners.defaultPermissionMode": "bypass" })).status).toBe(403);
  expect((await patch({ "session.autoRotate": "off", "threads.autoHideDelegatedAfter": "2h" })).status).toBe(200);
  expect((await patch({ "ui.fontSize": "small" })).status).toBe(409);
  f.store((store) => {
    const now = Date.now(),
      sessions = new PartnerSessions(store);
    sessions.used(alice, "a", "one", 300000, now - 86400000);
    sessions.used("bob", "b", "two", 300000, now - 86400000);
    expect(sessions.spentUses(now).map((use) => use.sessionId)).toEqual(["two"]);
    const task = {
      id: "t",
      title: "task",
      agentId: "a",
      owner: alice,
      startedBy: { agentId: "b", name: "B" },
      createdAt: new Date(now - 5000).toISOString(),
    };
    const p = preferences(store, alice);
    expect(visibleThread(task, now, p)).toBe(true);
    expect(visibleThread(task, now, preferences(store, "bob"))).toBe(false);
    expect(visibleThread({ ...task, ownerLast: { at: task.createdAt, text: "hello" } }, now, preferences(store, "bob"))).toBe(true);
  });
  expect((await patch({ "session.autoRotate": null }, 1)).data.data["session.autoRotate"]).toBe("balanced");
}, 30000);
it("resumes the same team on retries, signals one owner input and advances only after a real delegation result", async () => {
  const f = await partnersFixture(cleanup);
  const first = await f.api("/starter-teams/apply", starter);
  expect(first).toMatchObject({
    status: 200,
    data: { stage: "welcome", members: { leader: { kernel: "codex" }, engineer: { kernel: "codex" } } },
  });
  expect(Object.keys(first.data.members)).toHaveLength(2);
  const { leaderId, version } = first.data;
  expect((await f.api("/starter-teams/apply", starter)).data.leaderId).toBe(leaderId);
  const text = "Can the engineer check this?";
  const intent = { action: "delegate", text, key: "try", version };
  for (let i = 0; i < 2; i++) expect((await f.api("/onboarding/action", intent)).data.version).toBe(version + 1);
  f.respond(async (turn) => {
    if (turn.agentId === leaderId && turn.text === text) await turn.call("partners", { message: { to: "工程师" } });
    return "ok";
  });
  await f.say(leaderId, text);
  await f.until(async () => (await f.api("/onboarding")).data.stage === "discuss", "guide");
  expect(f.turns[0]!.told.delegation).toContain("partners.message");
  expect(f.turns[1]!.told.delegation).toBeUndefined();
  expect(f.turns[0]!.body.instructions).not.toContain("For this request");
  const last = (await f.api("/onboarding")).data;
  expect((await f.api("/onboarding/action", { action: "replay", key: "again", version: last.version })).data.stage).toBe(
    "welcome",
  );
}, 45000);
it("exposes config, dry run, safe creation, and partial failure in the packaged CLI protocol", async () => {
  const f = await partnersFixture(cleanup);
  const edge = await edgeProxy(cleanup, () => f.base, f.access.jwt);
  const cli = builtCli(cleanup, { CF_ACCESS_TOKEN: aliceToken });
  await cli("login", edge);
  expect((await cli("up", "--help")).json.help).toContain("--browser");
  expect((await cli("update", "--check")).json.status).toBe("source_install");
  expect((await cli("update", "--restart")).json.status).toBe("source_install");
  expect((await cli("config", "get", "updates.auto")).json.value).toBe(true);
  expect((await cli("config", "set", "updates.auto", "false")).json.data["updates.auto"]).toBe(false);
  expect((await cli("config", "reset", "updates.auto")).json.data["updates.auto"]).toBe(true);
  expect((await cli("config", "list")).json.keys["ui.fontSize"].allowed).toEqual(["small", "standard", "large"]);
  expect((await cli("config", "set", "partners.defaultPermissionMode", "bypass")).error.requiresHuman).toBe(true);
  expect((await cli("config", "set", "ui.fontSize", "large")).json.data["ui.fontSize"]).toBe("large");
  expect((await cli("config", "reset", "ui.fontSize")).json.data["ui.fontSize"]).toBe("standard");
  expect((await cli("team", "init", "--template", "starter", "--dry-run")).json.seats).toHaveLength(3);
  expect(f.service.agents(alice)).toHaveLength(1);
  expect((await cli("partner", "create", "review", "--profile", "cloud", "--model", "missing")).error).toMatchObject({
    partial: true,
    code: "model_not_available",
  });
  expect(
    (await cli("partner", "create", "unsafe", "--profile", "cloud", "--permission-mode", "bypass")).error.requiresHuman,
  ).toBe(true);
}, 120000);

it("keeps a blank room empty and resumes interrupted setup after restarting Mau", async () => {
  const f = await partnersFixture(cleanup);
  await f.service.delete(alice, f.agent.id);
  const apply = (body = starter) => f.api("/starter-teams/apply", body);
  expect((await apply({template: "blank", key: "empty"})).data.stage).toBe("done");
  expect(f.service.agents(alice)).toHaveLength(0);
  const create = f.service.create.bind(f.service);
  const interrupted = vi.spyOn(f.service,"create").mockImplementation((owner,name) => {
    if (name === "工程师") return Promise.reject(new Error("interrupted_setup"));
    return create(owner,name);
  });
  expect((await apply()).status).toBeGreaterThanOrEqual(400);
  interrupted.mockRestore();
  const partial = (await f.api("/onboarding")).data;
  expect(partial.partial).toBe(true);
  const leader = partial.members.leader.id;
  await f.restart();
  const attempts = await Promise.all([apply(),apply()]);
  for (const attempt of attempts) {
    expect(attempt).toMatchObject({status:200, data:{leaderId:leader,stage:"welcome",partial:false,canDiscuss:false}});
  }
  expect(f.service.agents(alice)).toHaveLength(2);
  expect((await f.api("/doctor")).data.kernels.some((k:{kernel:string})=>k.kernel==="codex")).toBe(true);
  expect((await f.api("/starter-teams/login", { kernel: "rm -rf /" })).status).toBe(400);
  expect((await f.api("/starter-teams/login", { kernel: "claude" })).status).toBe(403);
}, 60000);
