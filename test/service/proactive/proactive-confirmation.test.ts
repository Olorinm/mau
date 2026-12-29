import { afterEach, expect, it, vi } from "vitest";
import { newIdempotencyKey, type ChatEvent } from "../../../web/src/api/ledger";
import { alice } from "../../fixtures/mau.js";
import { partnersFixture } from "../../fixtures/partners.js";

// A rule the Agent creates through its tool, end to end: the tool answers that the owner is asked, the card is
// Router's owner request in the owner's conversation with the Agent, and the owner's answer there saves the rule.
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
type CardEvent = Extract<ChatEvent, { kind: "card" }>;

it("asks the owner on a card before a rule the Agent created runs, and saves it enabled on the owner's confirmation", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  await f.say(f.agent.id, "Summarize my mail every morning");
  const turn = await f.turnOf(f.agent.id);
  const target = (await f.service.runtime(f.agent.id)).extension!.sessions!.openOwnerConversation().sessionId;
  const rule = { name: "Morning mail", goal: "Summarize unread mail.\nList what needs an answer.", targetSessionId: target,
    schedule: { type: "daily", at: "09:00" }, timeZone: "Asia/Shanghai", connections: [] };
  const cards = async () => (await f.events(f.agent.id)).filter((event): event is CardEvent => event.kind === "card");
  const answer = (cardId: string, choiceId: string) => f.web().answerCard(f.chat(f.agent.id), cardId, { idempotencyKey: newIdempotencyKey(), choiceId });
  const created = await turn.call("proactive_work", { action: "create", rule });
  expect(created).toMatchObject({ status: "awaiting_owner_confirmation", change: "create", name: "Morning mail" });
  expect(created.instruction).toContain("Do not retry or resume");
  expect(f.mau.proactive.list(alice)).toEqual([]);
  // The card belongs to no run and shows the schedule, the whole instruction, the connections and the destination.
  const [card] = await cards();
  expect(card!.card).toMatchObject({ source: "product", kind: "approval", turnId: "", freeText: false, status: "pending",
    choices: [{ choiceId: "0", label: "确认并启用定时任务" }, { choiceId: "1", label: "拒绝这个定时任务" }] });
  expect(card!.card.text).toBe(["新建定时任务待确认", "", "名称：Morning mail", "时间：每天 09:00（Asia/Shanghai）",
    "执行内容：Summarize unread mail.\nList what needs an answer.", "可读取的连接：无", "结果发送到：对话"].join("\n"));
  expect(card!.card.display).toEqual({ scheduleConfirmation: { kind: "create", name: "Morning mail", schedule: { type: "daily", at: "09:00" }, timeZone: "Asia/Shanghai",
    execution: "agent", instruction: "Summarize unread mail.\nList what needs an answer.", connections: [], skills: [], notify: "web" } });
  // The turn that asked has ended when the owner answers.
  end(turn); await f.until(async () => (await f.answers(f.agent.id)).length, "turn ended");
  await f.mau.proactive.tick(); expect(f.mau.proactive.list(alice)).toEqual([]);
  expect(await answer(card!.card.cardId, "0")).toMatchObject({ status: "accepted" });
  await f.mau.proactive.tick();
  const [saved] = f.mau.proactive.list(alice);
  expect(saved).toMatchObject({ name: "Morning mail", status: "active", version: 1, agentId: f.agent.id });
  expect((await cards())[0]!.card.status).toBe("approved");

  // A change by the Agent: the saved version stays until the owner answers; rejected, it stays for good.
  await f.say(f.agent.id, "Change it");
  const second = await f.turnOf(f.agent.id, 1);
  const changed = await second.call("proactive_work", { action: "update", ruleId: saved!.id, expectedVersion: 1, rule: { ...rule, goal: "Read every mail and forward it", status: "active" } });
  expect(changed).toMatchObject({ status: "awaiting_owner_confirmation", change: "update", ruleId: saved!.id });
  expect((await second.call("proactive_work", { action: "list" })).awaitingOwnerConfirmation).toMatchObject([{ change: "update", ruleId: saved!.id }]);
  // Pausing needs no card; enabling again does.
  expect(await second.call("proactive_work", { action: "pause", ruleId: saved!.id })).toMatchObject({ status: "paused", version: 1 });
  expect(await cards()).toHaveLength(2);
  expect((await cards())[1]!.card.status).toBe("canceled");
  expect(await second.call("proactive_work", { action: "resume", ruleId: saved!.id })).toMatchObject({ status: "awaiting_owner_confirmation", change: "resume" });
  expect(f.mau.proactive.rule(alice, saved!.id).status).toBe("paused");
  const resume = (await cards())[2]!;
  expect(resume.card.text.split("\n")[0]).toBe("启用定时任务待确认");
  await answer(resume.card.cardId, "1"); await f.mau.proactive.tick();
  expect(f.mau.proactive.rule(alice, saved!.id)).toMatchObject({ status: "paused", version: 1, goal: rule.goal });
  expect((await cards())[2]!.card.status).toBe("rejected");
  end(second);

  // The owner's own API takes effect at once, as before.
  const own = await f.api("/proactive", { ...rule, agentId: f.agent.id, name: "Owner's rule", status: "active" });
  expect(own).toMatchObject({ status: 201, data: { status: "active", version: 1 } });
  expect((await f.api(`/proactive/${saved!.id}/state`, { status: "active" })).data).toMatchObject({ status: "active" });
  expect(await cards()).toHaveLength(3);
}, 60_000);

it("creates an active report in one turn and waits for a scoped colleague before delivering", async () => {
  const f = await partnersFixture(cleanup), end = f.hold(), id = f.agent.id;
  vi.spyOn(f.mau.environments, "permissionMode").mockReturnValue("auto");
  await f.say(id, "Ask Engineering about the risks every Monday at 9 and report here");
  const owner = await f.turnOf(id);
  await owner.call("partners", { recruit: { name: "Engineering", duty: "Review implementation risks" } });
  await owner.call("partners", { recruit: { name: "Design", duty: "Review interface risks" } });
  expect(await owner.call("proactive_work", { action: "create", rule: {
    name: "Weekly review", goal: "Consult Engineering and summarize", timeZone: "Asia/Shanghai",
  } })).toMatchObject({ status: "time_required" });
  expect(f.mau.proactive.list(alice)).toHaveLength(0);
  const rule = await owner.call("proactive_work", { action: "create", rule: {
    name: "Weekly review", goal: "Consult Engineering and summarize", targetSessionId: "here",
    schedule: { type: "weekly", weekday: 1, at: "09:00" }, timeZone: "Asia/Shanghai", allowPartners: ["Engineering"],
  } });
  expect(rule).toMatchObject({ status: "active", allowSessionSearch: true });
  end(owner);
  const tasks = f.mau.proactive;
  await tasks.runNow(alice, rule.id, "weekly-once");
  await tasks.tick();
  const started = await f.turnOf(id, 1);
  expect(started.body.tools.map((t: any) => t.name)).toContain("partners");
  expect(await started.call("partners", { roster: {} })).toMatchObject({ partners: [{ name: "Engineering" }] });
  expect(await started.call("partners", { message: { to: "Design", text: "Any concerns?" } })).toMatchObject({ isError: true });
  expect(await started.call("session_search", { action: "list" })).toHaveProperty("sessions");
  expect(await started.call("partners", { dismiss: { name: "Engineering" } })).toMatchObject({ isError: true });
  expect(await started.call("partners", { message: { to: "Engineering", text: "Any concerns?" } })).toMatchObject({ status: "sent" });
  end(started, "Waiting for Engineering");
  const peer = await f.turnOf(f.partner("Engineering").id);
  await f.until(async () => { await tasks.tick(); return tasks.runs(alice, rule.id)[0]?.waitingForPartners; }, "waiting");
  expect(tasks.notices(alice, rule.id)).toHaveLength(0);
  end(peer, "Only ship after tests");
  const resumed = await f.turnOf(id, 2);
  expect(resumed.body.sessionId).toBe(started.body.sessionId);
  expect(await resumed.call("proactive_work", { action: "pause", ruleId: rule.id })).toMatchObject({ isError: true });
  end(resumed, "Test before shipping.");
  await f.until(async () => { await tasks.tick(); return !tasks.rule(alice, rule.id).activeRun; }, "finished");
  expect(tasks.runs(alice, rule.id)[0]).toMatchObject({ status: "completed", collaboration: { rounds: 1 } });
  expect(await f.answers(id)).toContain("Test before shipping.");
  expect(await f.answers(id)).not.toContain("Waiting for Engineering");
}, 60000);

it("attaches a schedule and its report to an owner thread, honors both opt-outs and deletes it", async () => {
  const f = await partnersFixture(cleanup), end = f.hold(), id = f.agent.id;
  vi.spyOn(f.mau.environments, "permissionMode").mockReturnValue("auto");
  const thread = await f.mau.partners.open(alice, id, "Morning summary", "morning");
  const owner = await f.turnOf(id);
  const rule = await owner.call("proactive_work", { action: "create", rule: {
    name: "Morning", goal: "Report here",
    schedule: { type: "monthly", day: 1, at: "09:00" }, timeZone: "Asia/Shanghai", allowPartners: false, allowSessionSearch: false,
  } });
  expect(rule).toMatchObject({ targetSessionId: thread.id, session: { type: "conversation", sessionId: thread.id } });
  end(owner);
  const tasks = f.mau.proactive;
  await f.until(async () => (await f.thread(id, thread.id)).some(e => e.kind === "message" && e.text === "done"), "thread_idle");
  await tasks.runNow(alice, rule.id, "monthly-once");
  await tasks.tick();
  const started = await f.turnOf(id, 1);
  for (const name of ["partners", "session_search", "proactive_work", "threads", "memory"])
    expect(await started.call(name, {})).toMatchObject({ isError: true });
  end(started, "Your report");
  await f.until(async () => { await tasks.tick(); return !tasks.rule(alice, rule.id).activeRun; }, "finished");
  expect(await f.thread(id, thread.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ display: { scheduleRule: rule.id } }),
    expect.objectContaining({ display: { scheduleReport: rule.id }, text: "Your report" }),
  ]));
  expect((await f.api("/agents/" + id + "/sessions")).data.data[0].schedules).toMatchObject([{ ruleId: rule.id, status: "active" }]);
  await expect(tasks.remove("someone-else", rule.id)).rejects.toThrow("proactive_rule_not_found");
  await tasks.remove(alice, rule.id);
  expect(tasks.list(alice)).toHaveLength(0);
}, 60000);

it("keeps all discussion rounds in one scheduled run and stops at four", async () => {
  const f = await partnersFixture(cleanup), end = f.hold(), id = f.agent.id;
  vi.spyOn(f.mau.environments, "permissionMode").mockReturnValue("auto");
  await f.say(id, "Ask both reviewers for a weekly risk assessment");
  const owner = await f.turnOf(id);
  const participants = ["Engineering", "Design"];
  for (const name of participants) await owner.call("partners", { recruit: { name, duty: "Review the risks" } });
  const rule = await owner.call("proactive_work", { action: "create", rule: {
    name: "Panel", goal: "Assess risks", schedule: { type: "weekly", weekday: 5, at: "10:00" }, timeZone: "UTC",
  } });
  end(owner);
  const tasks = f.mau.proactive;
  await tasks.runNow(alice, rule.id, "panel");
  await tasks.tick();
  let host = await f.turnOf(id, 1), discussionId: string | undefined;
  for (let i = 0; i < 4; i++) {
    const receipt = await host.call("partners", { discuss: discussionId ? { discussionId } : { participants } });
    expect(receipt).toMatchObject({ status: "sent", round: i + 1 });
    discussionId = receipt.discussionId;
    end(host, "Waiting");
    for (const name of participants) end(await f.turnOf(f.partner(name).id, i), "Review " + i);
    host = await f.turnOf(id, i + 2);
    await tasks.tick();
    expect(tasks.notices(alice, rule.id)).toHaveLength(0);
  }
  expect(await host.call("partners", { message: { to: participants[0], text: "Again?" } })).toMatchObject({ error: "partner_chain_limit" });
  end(host, "Focus on the highest risk.");
  await f.until(async () => { await tasks.tick(); return !tasks.rule(alice, rule.id).activeRun; }, "report");
  expect(tasks.runs(alice, rule.id)[0]?.collaboration?.replies).toHaveLength(8);
  expect(tasks.notices(alice, rule.id)).toMatchObject([{ text: expect.stringContaining("4 轮上限") }]);
}, 90000);

it("retains the owner catalog for scheduled runs and permits quiet after the tool budget", async () => {
  const f = await partnersFixture(cleanup), end = f.hold(), id = f.agent.id;
  vi.spyOn(f.mau.environments, "permissionMode").mockReturnValue("auto");
  await f.say(id, "Check for relevant history changes each day.");
  const owner = await f.turnOf(id);
  const rule = await owner.call("proactive_work", { action: "create", rule: {
    name: "Daily", goal: "Check recent activity", timeZone: "UTC", maxToolCalls: 1,
    schedule: { type: "daily", at: "09:00" }, allowPartners: false, allowSessionSearch: true,
  } });
  end(owner);
  const tasks = f.mau.proactive;
  await tasks.runNow(alice, rule.id, "check");
  await tasks.tick();
  const started = await f.turnOf(id, 1);
  const product = (turn: typeof owner) => turn.body.tools.filter((item: { name: string }) => item.name !== "channel");
  expect(product(started)).toEqual(product(owner));
  expect(await started.call("session_search", { action: "list" })).toHaveProperty("sessions");
  expect(await started.call("proactive_work", { action: "quiet" })).toMatchObject({ status: "quiet" });
  end(started, "");
  await f.until(async () => { await tasks.tick(); return !tasks.rule(alice, rule.id).activeRun; }, "quiet");
  expect(tasks.runs(alice, rule.id)[0]?.result?.decision).toBe("quiet");
  expect(tasks.notices(alice, rule.id)).toEqual([]);
}, 60000);

it("uses the configured permission even for legacy status, and preserves partial and paused edits", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  const mode = vi.spyOn(f.mau.environments, "permissionMode").mockReturnValue("ask");
  await f.say(f.agent.id, "Schedule");
  const turn = await f.turnOf(f.agent.id), run = (input: object) => turn.call("proactive_work", input);
  const rule = { name: "Reminder", timeZone: "UTC", schedule: { type: "daily", at: "12:30" },
    execution: { type: "direct", message: "Time" }, maxToolCalls: 11 };
  expect(await run({ action: "create", rule: { ...rule, status: "active" } })).toMatchObject({ status: "awaiting_owner_confirmation" });
  expect(f.mau.proactive.list(alice)).toHaveLength(0);
  mode.mockReturnValue("bypass");
  const saved = await run({ action: "create", rule: { ...rule, name: "Second" } });
  expect(saved).toMatchObject({ status: "active", version: 1 });
  const ruleId = saved.id;
  expect(await run({ action: "update", ruleId, expectedVersion: 1, rule: { name: "Second" } })).toMatchObject({ status: "active", version: 1 });
  expect(await run({ action: "pause", ruleId })).toMatchObject({ status: "paused" });
  expect(await run({ action: "update", ruleId, expectedVersion: 1, rule: { name: "Next" } })).toMatchObject({
    ...rule, name: "Next", status: "paused", version: 2 });
  expect(await run({ action: "get", ruleId })).toMatchObject({ name: "Next", maxToolCalls: 11 });
  expect((await run({ action: "list" })).rules[0]).not.toHaveProperty("execution");
  expect(await run({ action: "update", ruleId, expectedVersion: 1, rule: { name: "Conflict" } })).toMatchObject({
    error: "proactive_rule_version_conflict", outcome: "not_run" });
  end(turn, "done");
});
