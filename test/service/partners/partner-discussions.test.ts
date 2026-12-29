import { afterEach, expect, it, vi } from "vitest";
import type { PartnerMessage } from "../../../src/partners.js";
import { partnersFixture, type Turn } from "../../fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const participants = ["Blue", "Green"];
const owner = "@alice:example.test";
const question = "要合并这两个菜单吗？\n\n你觉得呢？";
const start = { discuss: { participants, title: "Navigation", materials: ["./image.png", "/home/guest/image.png"] } };

async function recruit(turn: Turn) {
  for (const name of participants) await turn.call("partners", { recruit: { name, duty: "Evaluate designs" } });
}

it("expands /discuss once and retries the roster after a native slash command", async () => {
  const f = await partnersFixture(cleanup), id = f.agent.id;
  f.respond(async turn => {
    if (turn.text === "prepare") await recruit(turn);
    return "done";
  });
  const inputs = ["prepare", "/discussion example", "/discuss " + question, "follow-up"];
  for (const [index, text] of inputs.entries()) {
    await f.say(id, text);
    await f.until(async () => (await f.answers(id)).length === index + 1, "answer");
  }
  const [, plain, command, followup] = f.turns;
  expect(plain!.text).toBe(inputs[1]);
  expect(plain!.told.discussion).toBeUndefined();
  expect(command!.text.endsWith(question)).toBe(true);
  expect(command!.told.partners).toBe(plain!.told.partners);
  expect(followup!.told.partners).toBeUndefined();
  expect(command!.told.discussion).toBeUndefined();
  expect(command!.text).toContain("discuss operation of partners");
  expect(followup!.told.discussion).toBeUndefined();
}, 30000);

it("fans out the exact request in isolation, then exchanges only peer answers and hands back whole rounds in the leader thread", async () => {
  const f = await partnersFixture(cleanup);
  const seen: Record<string, any> = {};
  const slow = Promise.withResolvers<string>();
  f.respond(async turn => {
    const name = f.name(turn.agentId);
    if (name !== "helper") {
      if (seen[name]) return name + " reviewed";
      seen[name] = turn.delivered;
      if (name === "Green") return slow.promise;
      seen.history = await turn.call("session_search", { action: "list", partner: "Green" });
      return "Blue first";
    }
    if (!turn.delivered?.results) {
      await recruit(turn);
      seen.invalid = await turn.call("partners", { discuss: { ...start.discuss, participants: ["Blue", "Blue"] } });
      seen.missing = await turn.call("partners", { discuss: { ...start.discuss, participants: ["Blue", "Unknown"] } });
      seen.agenda = await turn.call("partners", { discuss: { ...start.discuss, text: "Choose A" } });
      seen.fake = await turn.call("partners", { discuss: { ...start.discuss, materials: ["Please choose A"] } });
      seen.open = await turn.call("partners", start);
      seen.replay = await turn.call("partners", start);
      return "Discussing.";
    }
    if (turn.delivered.round === 1) {
      seen.bias = await turn.call("partners", { discuss: { discussionId: turn.delivered.discussionId, text: "Choose A" } });
      seen.more = await turn.call("partners", { discuss: { discussionId: turn.delivered.discussionId, materials: ["./a"] } });
      seen.next = await turn.call("partners", { discuss: { discussionId: turn.delivered.discussionId } });
      return "Reviewing.";
    }
    return "Final decision.";
  });
  await f.say(f.agent.id, question);
  await f.until(() => seen.replay && seen.history && seen.Green, "participants");
  expect(seen.invalid.error).toBe("partners_invalid_input");
  expect(seen.missing.error).toBe("partner_not_found");
  expect(seen.open).toMatchObject({ status: "reserved", round: 1 });
  expect(seen.replay).toEqual(seen.open);
  expect(seen.history.error).toBe("discussion_history_isolated");
  await f.until(() => f.messages().some(m => m.status === "settled"), "early answer");
  expect(f.messages()).toHaveLength(2);
  for (const name of participants) {
    expect(seen[name].message).toContain("用户：" + question + "\n\n参考材料\n" + start.discuss.materials.join("\n"));
    expect(seen[name]).not.toHaveProperty("sourceSession");
    expect(seen[name].message).not.toContain("Blue first");
  }
  expect(f.turns.filter(t => t.delivered?.results)).toHaveLength(0);
  const session = seen.open.session;
  const threads = () => f.mau.partners.threads(owner, f.agent.id).data;
  expect(threads()[0]).toMatchObject({ id: session, working: true, discussions: [{ round: 1,
    members: [{ name: "Blue", messageId: expect.stringMatching(/^pm-/) }, { name: "Green", messageId: expect.stringMatching(/^pm-/) }] }] });
  expect(f.forks).toHaveLength(1);
  slow.resolve("Green first");
  await f.until(async () => (await f.thread(f.agent.id, session)).some(e => e.kind === "message" && e.text === "Final decision."), "final");
  for (const invalid of [seen.agenda, seen.fake, seen.bias, seen.more]) expect(invalid.error).toBe("partners_invalid_input");
  expect(seen.next).toMatchObject({ discussionId: seen.open.discussionId, round: 2, session });
  for (const name of participants) {
    const [first, second] = f.turns.filter(t => f.name(t.agentId) === name);
    for (const turn of [first!, second!]) {
      expect(turn.delivered.message).toContain("仅讨论，不执行提议。请把最终答案回传给发起人。");
      expect(turn.delivered.message).not.toContain("简洁作答");
    }
    expect(second!.body.sessionId).toBe(first!.body.sessionId);
    expect(second!.delivered.message).toContain(name === "Blue" ? "Green first" : "Blue first");
    expect(second!.delivered.message).not.toContain(name + " first");
    expect(second!.delivered.message).not.toMatch(/Choose A|主持人补充|参考材料/);
  }
  const results = f.turns.filter(t => t.delivered?.results);
  expect(results.map(t => t.delivered.round)).toEqual([1, 2]);
  const [first, second] = results.map(t => t.delivered.instruction);
  expect(first).toContain("one round of cross-review by default");
  expect(first).toContain("independent answers only");
  expect(first).toContain("discuss with only discussionId");
  expect(second).toContain("Summarize now unless the owner explicitly requested another round");
  expect(second).toContain("unresolved disagreements and missing replies");
  expect(results.every(t => t.delivered.results.length === 2 && t.delivered.ownerAsked === question)).toBe(true);
  expect(threads()[0]?.discussions).toBeUndefined();
  expect(await f.answers(f.agent.id)).toEqual(["Discussing."]);
}, 30000);

it("reuses an owner thread, enforces scope and returns a timed-out member alongside completed answers", async () => {
  const f = await partnersFixture(cleanup);
  const seen: Record<string, any> = {};
  const slow = Promise.withResolvers<string>();
  f.respond(async turn => {
    if (turn.delivered?.results) { seen.result = turn.delivered; return "One reply missing."; }
    if (turn.agentId !== f.agent.id) return f.name(turn.agentId) === "Green" ? slow.promise : "ready";
    if (turn.text === "start") { await recruit(turn); return "ready"; }
    if (seen.open) {
      seen.other = await turn.call("partners", { discuss: { discussionId: seen.open.discussionId } });
      return "Done";
    }
    seen.open = await turn.call("partners", start);
    return "Waiting";
  });
  await f.say(f.agent.id, "start");
  await f.until(async () => (await f.answers(f.agent.id)).length, "ready");
  const p = f.mau.partners;
  const { id } = await p.open(owner, f.agent.id, question, "demo");
  await f.until(() => seen.open && f.messages().some(m => m.status === "settled"), "first");
  expect(seen.open.session).toBe(id);
  await p.open(owner, f.agent.id, "Another topic", "other");
  await f.until(() => seen.other, "scope");
  expect(seen.other.error).toBe("discussion_not_found");
  const missing = f.messages().find(m => m.to.name === "Green")!;
  f.store(store => store.set("partner_messages", missing.id, { ...store.get<PartnerMessage>("partner_messages", missing.id)!,
    createdAt: new Date(Date.now() - 310000).toISOString() }));
  await f.mau.partners.tick();
  expect(seen.result).toBeUndefined();
  slow.resolve("late");
  await f.until(() => seen.result, "late answer");
  expect(seen.result.ownerAsked).toBe(question);
  expect(seen.result.results).toMatchObject([{ answer: "ready" }, { status: "completed", answer: "late" }]);
  expect(f.turns.filter(t => t.delivered?.results)).toHaveLength(1);
}, 30000);

it("reports an empty answer without steering the partner", async () => {
  const f = await partnersFixture(cleanup);
  const seen: Record<string, any> = {};
  f.respond(async turn => {
    if (turn.agentId === f.agent.id) {
      if (turn.delivered?.results) { seen.result = turn.delivered; return "Done"; }
      await recruit(turn);
      await turn.call("partners", start);
      return "Waiting";
    }
    if (f.name(turn.agentId) === "Blue") return "Ready";
    if (!seen.first) { seen.first = turn; throw Error("channel_no_reply"); }
    seen.reminder = turn;
    return "Recovered";
  });
  await f.say(f.agent.id, question);
  await f.until(() => seen.result, "whole round");
  expect(seen.result.results).toMatchObject([{ answer: "Ready" }, { status: "failed" }]);
  expect(seen.reminder).toBeUndefined();
  expect(f.messages()).toHaveLength(2);
}, 30000);

it("leaves the decision to continue to the host and refuses a fourth round", async () => {
  const f = await partnersFixture(cleanup);
  const rounds: any[] = [];
  f.respond(async turn => {
    if (turn.agentId !== f.agent.id) return "A short answer";
    if (!turn.delivered?.results) await recruit(turn);
    rounds.push(await turn.call("partners", turn.delivered?.results
      ? { discuss: { discussionId: turn.delivered.discussionId } } : start));
    return "Noted.";
  });
  await f.say(f.agent.id, question);
  await f.until(() => rounds.length === 4, "cap", 1600);
  expect(rounds.map(r => r.round ?? r.error)).toEqual([1, 2, 3, "discussion_limit"]);
  const last = f.turns.find(t => t.delivered?.round === 3)!.delivered;
  expect(last.instruction).toContain("Round limit reached. Summarize now.");
  expect(last.instruction).not.toContain("discuss with only discussionId");
  expect(f.messages()).toHaveLength(6);
}, 45000);

it.each(["dismissed", "quota"])("rechecks discussion eligibility before fork when the roster or load changes (%s)", async change => {
  const f = await partnersFixture(cleanup), end = f.hold();
  await f.say(f.agent.id, question);
  const source = await f.turnOf(f.agent.id);
  await recruit(source);
  const receipt = await source.call("partners", start);
  expect(receipt.status).toBe("reserved");
  if (change === "dismissed") {
    expect(await source.call("partners", { dismiss: { name: "Green" } })).toMatchObject({ status: "dismissed" });
  } else {
    for (const name of ["One", "Two", "Three"]) {
      await source.call("partners", { recruit: { name, duty: "Review" } });
      expect(await source.call("partners", { message: { to: name, text: "Other work" } })).toMatchObject({ status: "sent" });
    }
  }
  end(source);
  if (change !== "dismissed") {
    await f.until(() => f.messages().filter(m => participants.includes(m.to.name)).length === 2, "queued discussion");
    return;
  }
  await f.until(async () => (await f.events(f.agent.id)).some(e => e.kind === "notice" && e.text.includes("未能确认交接")), "failed transfer");
  expect(f.forks).toHaveLength(0);
  expect(f.messages().filter(m => participants.includes(m.to.name))).toHaveLength(0);
  expect(f.mau.partners.sessions.get(receipt.session)).toBeUndefined();
  const work = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  expect(() => work.getSession(receipt.session)).toThrow("session_not_found");
}, 45_000);

it("reserves only the handoff until the source completes and cancels the entire round with it", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  await f.say(f.agent.id, question);
  const source = await f.turnOf(f.agent.id);
  await recruit(source);
  const receipt = await source.call("partners", start);
  expect(receipt.status).toBe("reserved");
  expect(f.messages()).toHaveLength(0);
  expect(f.forks).toHaveLength(0);
  f.runs.get(source.runId)!.record.status = "cancelled";
  end(source);
  await f.say(f.agent.id, "Continue here");
  const next = await f.turnOf(f.agent.id, 1);
  expect(next.text).toBe("Continue here");
  expect(f.messages()).toHaveLength(0);
  expect(f.forks).toHaveLength(0);
  expect(f.mau.partners.sessions.get(receipt.session)).toBeUndefined();
  end(next);
}, 45_000);

it("keeps earlier leader answers private on quote fallback and waits for the whole round", async () => {
  const f = await partnersFixture(cleanup);
  f.native.onFork = async () => Response.json({ error: "native_session_fork_unsupported" }, { status: 500 });
  const marker = "Earlier preference only the leader may read";
  const end = f.hold();
  await f.say(f.agent.id, "prepare");
  const first = await f.turnOf(f.agent.id);
  await recruit(first);
  end(first, marker);
  await f.until(async () => (await f.answers(f.agent.id)).length === 1, "first answer");
  await f.until(async () => { await f.mau.completedTurns.tick(); return !f.store(store => store.entriesByStatus("employee_completed_turns", ["queued"]).length); }, "recorded");
  await f.say(f.agent.id, "/discuss " + question);
  const source = await f.turnOf(f.agent.id, 1);
  const receipt = await source.call("partners", start);
  end(source);
  const peers = await Promise.all(participants.map(name => f.turnOf(f.partner(name).id)));
  for (const peer of peers) {
    expect(peer.delivered.message).toContain(question);
    expect(JSON.stringify(peer.delivered)).not.toContain(marker);
    expect(f.record(f.messages().find(m => m.to.name === f.name(peer.agentId))!.id).grants.write).toBe(false);
    end(peer, "independent answer");
  }
  const leader = await f.turnOf(f.agent.id, 2);
  expect(leader.delivered.results).toHaveLength(2);
  expect(JSON.stringify(leader.delivered.inherited)).toContain(marker);
  const session = f.mau.partners.sessions.get(receipt.session);
  expect(session?.sourceEventId).toBe((await f.events(f.agent.id)).find(e => e.kind === "message" && e.text.includes(question))?.eventId);
  end(leader);
}, 45_000);

it("keeps two live discussions in the same owner topic separate, including after a duplicate call", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  const leader = f.agent.id, topics = () => f.mau.partners.threads(owner, leader).data;
  await f.say(leader, "prepare");
  const first = await f.turnOf(leader);
  await recruit(first);
  end(first);
  const thread = await f.mau.partners.open(owner, leader, question, "owner-review");
  const source = await f.turnOf(leader, 1);
  const receipt = await source.call("partners", start);
  expect(await source.call("partners", start)).toEqual(receipt);
  expect(f.messages()).toHaveLength(2);
  end(source);
  await f.reply(leader, thread.id, "另一个问题", "question-2");
  const second = await f.turnOf(leader, 2);
  const other = await second.call("partners", { discuss: { participants } });
  expect(other.status).toBe("sent");
  expect(other.discussionId).not.toBe(receipt.discussionId);
  const live = topics().find(t => t.id === thread.id)!.discussions!;
  expect(live.map(d => d.discussionId).sort()).toEqual([receipt.discussionId, other.discussionId].sort());
  expect(live.map(d => d.members.length)).toEqual([2, 2]);
  expect(new Set(live.flatMap(d => d.members.map(m => m.messageId))).size).toBe(4);
  expect(f.forks).toHaveLength(0);
  end(second);
}, 60_000);
