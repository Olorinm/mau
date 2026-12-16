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
  expect(first.data.permissionVersion).toBeUndefined();
  expect((await choose(f.base, authorize)).status).toBe(409);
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

const bypassHost = { "personal--bypass": { available: true, permissionVariant: { mode: "bypass", baseId: "personal" } } };
const authorize = { version: 1, preferenceVersion: 0, choice: "bypass", confirmBypass: true };
const permissionPath = "/onboarding/permission";
const choose = (base: string, body: unknown) => fetch(base + "/_mau/v1" + permissionPath, {
  method: "POST", body: JSON.stringify(body),
  headers: { authorization: "Bearer alice", "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" },
});

it("only accepts an explicit owner confirmation and changes just supported starter members, once", async () => {
  const f = await partnersFixture(cleanup, {
    runtimes: {
      ...bypassHost, claude: { kernel: "claude", model: "claude-main" },
      "personal--ask": { available: true, permissionVariant: { mode: "ask", baseId: "personal" } },
    },
    profile: { otherKernels: [{ kernel: "claude", runtimeId: "claude" }] },
  });
  const { data } = await f.api("/starter-teams/apply", starter);
  expect(data.permissionVersion).toBe(0);
  expect((await f.api(permissionPath, authorize)).status).toBe(403);
  expect((await choose(f.base, { ...authorize, confirmBypass: undefined })).status).toBe(403);
  expect((await choose(f.base, { ...authorize, agentId: f.agent.id })).status).toBe(400);
  expect((await f.api("/onboarding/action", { ...authorize, action: "skip", key: "x" })).status).toBe(400);
  expect((await f.api("/preferences")).data.data["partners.defaultPermissionMode"]).toBe("default");
  for (const agent of f.service.agents(alice)) expect(f.mau.environments.permissionMode(agent.id)).toBe("default");
  await f.mau.environments.setPermissionMode(alice, data.members.engineer.id, "ask");
  expect((await choose(f.base, authorize)).status).toBe(200);
  expect((await f.api("/preferences")).data.data["partners.defaultPermissionMode"]).toBe("bypass");
  expect(f.mau.environments.permissionMode(f.agent.id)).toBe("default");
  expect(f.mau.environments.permissionMode(data.members.advisor.id)).toBe("default");
  for (const { id } of [data.members.leader, data.members.engineer]) {
    expect(f.mau.environments.permissionMode(id)).toBe("bypass");
    expect(f.mau.router.connections.configuration(f.service.owned(id, alice))?.host?.runtimeId).toBe("personal--bypass");
  }
  expect((await choose(f.base, authorize)).status).toBe(409);
  expect((await f.api("/onboarding/action", { action: "replay", version: 2, key: "repeat" })).data.permissionVersion).toBeUndefined();
}, 45000);

it("rejects a stale choice after the owner explicitly saves the default", async () => {
  const f = await partnersFixture(cleanup, { runtimes: bypassHost });
  expect((await f.api("/starter-teams/apply", starter)).data.permissionVersion).toBe(0);
  const save = (value: string | null, version: number) =>
    f.api("/preferences", { version, changes: { "partners.defaultPermissionMode": value } }, "alice", undefined, "PATCH");
  expect((await save("default", 0)).status).toBe(200);
  expect((await save(null, 1)).status).toBe(200);
  expect((await f.api("/onboarding")).data.permissionVersion).toBeUndefined();
  expect((await choose(f.base, { ...authorize, preferenceVersion: 2 })).status).toBe(409);
  expect((await f.api("/preferences")).data.data["partners.defaultPermissionMode"]).toBe("default");
}, 45000);

it("leaves the permission preference and the team unchanged on a failed switch or a default choice", async () => {
  const f = await partnersFixture(cleanup, { runtimes: bypassHost });
  const { data } = await f.api("/starter-teams/apply", starter);
  const env = f.mau.environments, switchMode = env.setPermissionMode.bind(env);
  const change = vi.spyOn(env, "setPermissionMode").mockImplementation((owner, id, mode) =>
    id === data.members.engineer.id ? Promise.reject(new Error("switch_failed")) : switchMode(owner, id, mode));
  expect((await choose(f.base, authorize)).ok).toBe(false);
  expect(change.mock.calls.map(([, , mode]) => mode)).toEqual(["bypass", "bypass", "default"]);
  change.mockRestore();
  expect((await choose(f.base, { version: 1, preferenceVersion: 0, choice: "default" })).status).toBe(200);
  expect((await choose(f.base, authorize)).status).toBe(409);
  expect((await f.api("/onboarding")).data.permissionVersion).toBeUndefined();
  expect((await f.api("/preferences")).data).toMatchObject({ version: 0, data: { "partners.defaultPermissionMode": "default" } });
  for (const agent of f.service.agents(alice)) expect(env.permissionMode(agent.id)).toBe("default");
}, 45000);
