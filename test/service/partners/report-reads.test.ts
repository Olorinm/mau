import { afterEach, expect, it, vi } from "vitest";
import { alice } from "../../fixtures/mau.js";
import { partnersFixture, type PartnersFixture } from "../../fixtures/partners.js";
import { partnerConversations } from "../../fixtures/partner-console.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

async function batch(f: PartnersFixture, names: string[], parent = false, cancel?: string) {
  const end = f.hold(), leader = f.agent.id;
  let source = f.chat(leader);
  if (parent) source = (await f.api(`/agents/${leader}/sessions`, { text: "Survey", key: "survey" })).data.chatId;
  else await f.say(leader, "Survey");
  const first = await f.turnOf(leader);
  const targets = [];
  for (const name of names) {
    await first.call("partners", { recruit: { name, duty: "Research alternatives" } });
    const sent = await first.call("partners", { message: { to: name, text: "Collect evidence" } });
    const agentId = f.partner(name).id, sessionId = sent.session, turn = await f.turnOf(agentId);
    targets.push({ agentId, sessionId, messageId: sent.messageId, chatId: `obs:${agentId}:${sessionId}`, turn });
    if (name === cancel) await f.web().cancelTurn(`obs:${agentId}:${sessionId}`, (await f.admission(turn)).reference);
    else end(turn, name + " replied");
  }
  await f.until(() => targets.every(t => f.record(t.messageId).status === "settled"), "settled");
  end(first, "Collecting evidence");
  const report = await f.turnOf(leader, 1);
  expect(report.delivered?.results).toHaveLength(names.length);
  const finish = async () => {
    end(report, "Combined report");
    return f.until(async () => (await f.web().events(source)).events.find(e => e.kind === "message" && e.text === "Combined report"), "report");
  };
  return { end, source, targets, report, finish };
}

for (const parent of [false, true]) it("reads exactly the completed replies reported in " + (parent ? "a parent thread" : "a DM"), async () => {
  const f = await partnersFixture(cleanup);
  const { source, targets, finish } = await batch(f, ["north", "south"], parent);
  const web = f.web();
  const internal = await web.chat(source);
  await web.read(source, internal.lastSeq);
  for (const t of targets) expect((await web.chat(t.chatId)).unread).toBeGreaterThan(0);
  const report = await finish();
  await web.read(source, report.seq - 1);
  const replies = await Promise.all(targets.map(async t => {
    const reply = (await f.thread(t.agentId, t.sessionId)).find(e => e.kind === "message" && e.role === "assistant")!;
    expect((await web.chat(t.chatId)).readSeq).toBe(0);
    return reply.seq;
  }));
  // Simulate outbox retention and a newer reply arriving before the reader catches up.
  await f.until(() => targets.every(t => f.record(t.messageId).status === "returned"), "returned");
  f.store(store => { for (const t of targets) store.delete("partner_messages", t.messageId); });
  const t = targets[0]!, other = targets[1]!;
  const ledger = f.service.hubs.hub(alice).resolve(t.chatId).ledger;
  ledger.append(t.sessionId, { kind: "message", role: "assistant", senderType: "agent", senderId: t.agentId, body: { text: "Update" } });
  const read = await web.read(source, report.seq);
  expect(read.linked).toHaveLength(2);
  expect(await web.chat(t.chatId)).toMatchObject({ readSeq: replies[0], unread: 1 });
  expect(await web.chat(other.chatId)).toMatchObject({ readSeq: replies[1], unread: 0 });
  expect((await web.chat(other.chatId)).lastSeq).toBeGreaterThan(replies[1]!);
  expect((await web.read(source, report.seq)).linked).toBeUndefined();
  expect((await web.read(source, 1)).readSeq).toBe(report.seq);
  expect((await web.chat(t.chatId)).unread).toBe(1);
}, 30_000);

it("keeps failed work unread even when a report mentions it", async () => {
  const f = await partnersFixture(cleanup), scene = await partnerConversations(f);
  const source = f.chat(scene.hub);
  const report = await f.until(async () => (await f.events(scene.hub)).find(e => e.kind === "message" && e.role === "assistant" && e.text.includes("酒店订好了")), "report");
  await f.web().read(source, report.seq);
  const [ok, failed] = scene.messageIds.map(id => f.record(id)).map(m => `obs:${m.to.agentId}:${m.sessionId}`);
  expect((await f.web().chat(ok!)).unread).toBe(0);
  expect((await f.web().chat(failed!)).unread).toBeGreaterThan(0);
}, 30_000);

it("skips pending approvals, questions, running work and archived threads independently", async () => {
  const f = await partnersFixture(cleanup);
  const { source, targets, finish } = await batch(f, ["approval", "question", "running", "archive"]);
  const report = await finish();
  for (const [index, kind] of (["approval", "question"] as const).entries()) {
    const t = targets[index]!, ledger = f.service.hubs.hub(alice).resolve(t.chatId).ledger;
    const message = ledger.events(t.sessionId)[0]!;
    ledger.addCard({ cardId: kind, kind, callId: "call", runId: t.turn.runId, claimId: "claim",
      sessionKey: t.sessionId, turnId: message.turnId!, eventId: message.eventId });
  }
  const running = targets[2]!, archived = targets[3]!;
  await f.reply(running.agentId, running.sessionId, "Go on", "continue");
  await f.turnOf(running.agentId, 1);
  await f.mau.partners.archiveThread(alice, archived.agentId, archived.sessionId, true);
  expect((await f.web().read(source, report.seq)).linked).toBeUndefined();
  for (const t of targets.slice(0, 3)) expect((await f.web().chat(t.chatId)).readSeq).toBe(0);
  for (const t of targets.slice(0, 2)) {
    const ledger = f.service.hubs.hub(alice).resolve(t.chatId).ledger;
    await f.web().read(t.chatId, (await f.web().chat(t.chatId)).lastSeq);
    expect(ledger.pendingCards(t.sessionId)).toBe(1);
  }
}, 45_000);

it("does not cover a reply when the return turn is canceled", async () => {
  const f = await partnersFixture(cleanup);
  const { source, targets, report } = await batch(f, ["research"]);
  const { reference } = await f.admission(report);
  await f.web().cancelTurn(source, reference);
  await f.until(() => f.record(targets[0]!.messageId).status === "returned", "canceled");
  await f.web().read(source, (await f.web().chat(source)).lastSeq);
  expect((await f.web().chat(targets[0]!.chatId)).readSeq).toBe(0);
}, 30_000);

it("leaves a canceled task and a thread still waiting on another partner unread", async () => {
  const f = await partnersFixture(cleanup);
  const { end, source, targets, finish } = await batch(f, ["waiting", "canceled"], false, "canceled");
  const report = await finish(), waiting = targets[0]!, canceled = targets[1]!;
  expect(f.record(canceled.messageId).result?.status).toBe("canceled");
  await f.reply(waiting.agentId, waiting.sessionId, "Ask for another opinion", "follow-up");
  const follow = await f.turnOf(waiting.agentId, 1);
  expect(await follow.call("partners", { message: { to: "canceled", text: "One more opinion" } })).toMatchObject({ status: "sent" });
  await f.turnOf(canceled.agentId, 1);
  end(follow, "Awaiting opinion");
  await f.until(async () => !(await f.web().chat(waiting.chatId)).activeTurns, "idle while waiting");
  expect(f.mau.partners.threads(alice, waiting.agentId).active?.find(t => t.id === waiting.sessionId)?.waitingForPartner).toBe(true);
  expect((await f.web().read(source, report.seq)).linked).toBeUndefined();
  for (const t of targets) expect((await f.web().chat(t.chatId)).readSeq).toBe(0);
}, 30_000);
