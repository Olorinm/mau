import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS_MD, PARTNERS_DESCRIPTION, incoming, returned } from "../src/partner-text.js";
import { newIdempotencyKey } from "../web/src/api/ledger";
import { alice } from "./fixtures/mau.js";
import { partnersFixture, type Turn } from "./fixtures/partners.js";

// Partners working together through real Router runtimes: the owner writes in the web chat, a scripted Host runs
// the turns, and Mau carries messages between partners and their replies back to the owner.
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const duty = "Plans the Korea trip and tracks its bookings";

it("rejects mixed operations and accepts flat calls only in a session with the prior catalog", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  await f.say(f.agent.id, "Check the itinerary.");
  const turn = await f.turnOf(f.agent.id);
  const call = (input: unknown) => turn.call("partners", input);
  const legacy = { action: "recruit", name: "trip", duty };
  for (const invalid of [
    {}, legacy, { roster: {}, recruit: { name: "trip", duty } },
    { message: { to: "trip", permissionMode: "auto" } }, { roster: { to: "trip" } },
    { discuss: { participants: ["trip", "reviewer"], discussionId: "old" } },
    { message: { to: "trip" }, discuss: { discussionId: "old" } },
    { discuss: { discussionId: "old", materials: ["./guide.txt"] } },
  ]) expect(await call(invalid)).toMatchObject({ isError: true, error: "partners_invalid_input" });
  expect((await call({ roster: {} })).partners).toEqual([]);
  // The intermediate version already had threads, but partners still took a flat action.
  f.store(store => {
    for (const { id, value } of store.entries<Array<{ name: string }>>("business_session_catalog"))
      store.set("business_session_catalog", id, value.map(tool => tool.name !== "partners" ? tool :
        { ...tool, inputSchema: { properties: { action: { enum: ["recruit", "message", "roster"] } } } }));
  });
  expect(await call({ action: "thread", title: "wrong tool" })).toMatchObject({ error: "partners_invalid_input" });
  expect(await call(legacy)).toMatchObject({ status: "recruited" });
  expect(await call({ action: "message", to: "trip" })).toMatchObject({ status: "sent" });
  expect(f.messages().map(m => m.ownerAsked)).toEqual(["Check the itinerary."]);
  end(turn);
}, 30_000);

it("sends only the owner's input as new content, including after ten completed turns", async () => {
  const f = await partnersFixture(cleanup), id = f.agent.id;
  f.respond(() => "Received.");
  for (let i = 0; i < 11; i++) {
    const text = `Owner request ${i}`;
    await f.say(id, text);
    const { body } = await f.turnOf(id, i);
    expect(body.input).toBe(text);
    expect(body.context).toBeUndefined();
    expect(body.sessionId).toBe(f.turns[0]!.body.sessionId);
    expect(body.instructions).toBe(f.turns[0]!.body.instructions);
    expect(body.tools).toEqual(f.turns[0]!.body.tools);
    await f.until(async () => (await f.answers(id)).length === i + 1, "answer");
    await f.mau.completedTurns.tick();
  }
}, 45_000);

it("recruits a partner for the owner's topic, hands it the request and brings its reply back to the owner", async () => {
  const f = await partnersFixture(cleanup);
  const seen: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "korea-trip") return "Draft: five days in Seoul. Missing: the travel dates.";
    if (turn.delivered?.results) return "The trip partner drafted five days in Seoul and needs your travel dates.";
    seen.plain = await turn.call("partners", { roster: {} });
    seen.roster = await turn.call("partners", { roster: { options: true } });
    seen.recruit = await turn.call("partners", { recruit: { name: "korea-trip", duty } });
    seen.sent = await turn.call("partners", { message: { to: "korea-trip",
      text: "The owner wants a five-day Korea trip in spring. Draft an itinerary and say what you still need." } });
    return "I recruited korea-trip for this and will report when it answers.";
  });
  await f.say(f.agent.id, "Plan a Korea trip for me");
  const hub = await f.turnOf(f.agent.id);
  expect(hub.body.context).toBeUndefined();
  expect(hub.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["channel", "partners", "threads", "memory", "session_search", "proactive_work"]);
  const trip = await f.until(() => f.partner("korea-trip"), "recruit");
  const work = await f.turnOf(trip.id);
  // The roster is who the partners are and what waits. Recruit/configure choices come when options=true.
  expect(seen.plain).toEqual({ you: { name: "helper", duty: null }, partners: [], waitingForReplies: [], limits: { waitingMessages: 4 } });
  expect(seen.roster).toMatchObject({ you: { name: "helper", duty: null }, partners: [], waitingForReplies: [], limits: { waitingMessages: 4 },
    recruit: { kernels: ["codex"], efforts: ["low", "high"], yours: { kernel: "codex", model: "large", effort: "default" },
      models: [{ id: "large", label: "Large", efforts: ["low", "high"] }, { id: "small", label: "Small", efforts: ["low"] }] } });
  expect(seen.recruit).toEqual({ status: "recruited", partner: { name: "korea-trip", duty, kernel: "codex", permissionMode: "default", model: "default", effort: "default" } });
  expect(seen.sent).toMatchObject({ status: "sent", to: "korea-trip", expectsReply: true });
  expect(seen.sent).not.toHaveProperty("next");
  // The new partner runs in the recruiter's environment and is recorded as recruited by it.
  expect((await f.api(`/agents/${trip.id}`)).data).toMatchObject({ duty, dismissed: null, environment: { sharedFrom: f.agent.id, state: "ready" } });
  expect(f.creates).toBe(1);
  // The message is a turn of a session of its own at the partner, delivered as a tool output that names its sender.
  const record = f.record(seen.sent.messageId);
  expect(seen.sent).toMatchObject({ session: record.sessionId, title: "The owner wants a five-day Korea trip in spring. Draft an i…" });
  expect(record.sessionId).toMatch(/^ps-[0-9a-f]{32}$/);
  expect(work.body.input).toBe("");
  expect(work.body.toolOutput).toMatchObject({ namespace: "mau", name: "partners", retain: false });
  // The whole of what the partner reads: who sent it, when, and the message. What such a turn is, the tool's description says.
  expect(work.body.tools.find((tool: { name: string }) => tool.name === "partners").description).toBe(PARTNERS_DESCRIPTION);
  expect(work.delivered).toEqual({ from: { partner: "helper" }, sent: record.createdAt, sourceSession: record.sourceSession, ownerAsked: "Plan a Korea trip for me",
    message: "The owner wants a five-day Korea trip in spring. Draft an itinerary and say what you still need." });
  // Opened by a partner's message, the session has the product's tools and the memory snapshot an owner's message would
  // give it. It has no channel to write on: its answer goes back to the sender.
  expect(work.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["partners", "threads", "memory", "session_search", "proactive_work"]);
  expect(work.body.instructions).toContain("Name: korea-trip\nDuty: " + duty); expect(work.body.instructions).not.toContain("<MEMORY.md>");
  expect(work.told.partners).toBeUndefined();
  // The result returns as a turn of the sender in the conversation the owner asked in, and its answer goes to the owner there.
  const back = await f.turnOf(f.agent.id, 1);
  const settled = f.record(record.id);
  expect(back.delivered).toEqual({ from: { partner: "korea-trip" }, ...returned([{ ...settled, status: "returning" }]) });
  expect(back.delivered!.results).toEqual([{ messageId: record.id, to: "korea-trip", session: record.sessionId, sentAt: record.createdAt,
    yourMessage: "The owner wants a five-day Korea trip in spring. Draft an itinerary and say what you still need.", status: "completed", took: expect.stringMatching(/^\d+ s$/),
    answer: "Draft: five days in Seoul. Missing: the travel dates." }]);
  expect(back.body.toolOutput.name).toBe("partners");
  expect(Object.keys(back.told)).toEqual(["partners"]);
  expect(back.body.sessionId).toBe(hub.body.sessionId);
  // The partners changed since this conversation was shown them, so it is shown them again: names and duties, and
  // neither a status nor the reply that this very turn hands over.
  expect(back.told.partners).toBe(`Other partners:\n- korea-trip: ${JSON.stringify(duty)}`);
  await f.until(async () => (await f.answers(f.agent.id)).length === 2, "answer to the owner");
  expect(await f.answers(f.agent.id)).toEqual(["I recruited korea-trip for this and will report when it answers.",
    "The trip partner drafted five days in Seoul and needs your travel dates."]);
  await f.until(() => f.record(record.id).status === "returned", "returned");
  expect(f.record(record.id)).toMatchObject({ status: "returned", intent: "relay", from: { name: "helper" }, to: { name: "korea-trip", duty },
    origin: { connectionId: "web", chain: 0 }, grants: { write: true }, sentTo: { kernel: "codex", model: "large", effort: null },
    result: { status: "completed", answer: "Draft: five days in Seoul. Missing: the travel dates." }, delivery: { via: "turn" } });
  // In the sender's conversation the result stands after the answer of the turn that sent the message.
  expect((await f.events(f.agent.id)).filter(event => event.kind === "message").map(event => [event.role, event.sender.type, event.kind === "message" && event.origin || "channel"])).toEqual([
    ["user", "person", "channel"], ["assistant", "agent", "channel"], ["user", "agent", "delegation"], ["assistant", "agent", "channel"]]);
  // The message and the answer to it stand in the session the message opened at the partner, not in the partner's
  // conversation with the owner.
  expect((await f.events(trip.id)).filter(event => event.kind === "message")).toEqual([]);
  const transcript = (await f.thread(trip.id, record.sessionId!)).filter(event => event.kind === "message");
  expect(transcript).toMatchObject([
    { role: "user", sender: { type: "agent", id: f.agent.id, name: "helper" }, origin: "delegation", text: JSON.stringify(incoming(record)) },
    { role: "assistant", sender: { type: "agent", id: trip.id }, final: true, text: "Draft: five days in Seoul. Missing: the travel dates." }]);
  // The owner's list of partners and of the messages between them.
  expect((await f.api("/partners")).data.data).toMatchObject([
    { name: "helper", duty: null, kernel: "codex", status: "idle", waiting: { messages: 0, approvals: 0 } },
    { name: "korea-trip", duty, kernel: "codex", model: null, status: "idle", sharesEnvironmentOf: f.agent.id, recruitedBy: { id: f.agent.id, name: "helper" } }]);
  expect((await f.api("/partners/messages")).data.data).toMatchObject([{ id: record.id, from: { name: "helper" }, to: { name: "korea-trip" }, intent: "relay", status: "returned",
    connectionId: "web", deliveredBy: "turn", result: { status: "completed" } }]);
  expect((await f.api("/partners/messages", undefined, "bob")).data.data).toEqual([]);
  expect(f.service.agents(alice)).toHaveLength(2);
}, 60_000);

const tripTurns = (f: Awaited<ReturnType<typeof partnersFixture>>) => f.turns.filter(turn => f.name(turn.agentId) === "trip");

it("hands results that are ready together to their sender in one turn, after the turn that sent them has ended", async () => {
  const f = await partnersFixture(cleanup);
  let release = () => {};
  f.respond(async (turn: Turn) => {
    const name = f.name(turn.agentId);
    if (name === "trip") return "Flights cost 3000.";
    if (name === "hotels") return "Hotels cost 5000.";
    if (turn.delivered?.results) return "Flights 3000, hotels 5000.";
    await Promise.all([
      turn.call("partners", { recruit: { name: "trip", duty } }),
      turn.call("partners", { recruit: { name: "hotels", duty: "Compares hotels" } }),
    ]);
    await Promise.all([
      turn.call("partners", { message: { to: "trip", text: "Price the flights." } }),
      turn.call("partners", { message: { to: "hotels", text: "Price the hotels." } }),
    ]);
    await new Promise<void>(resolve => { release = resolve; });
    return "Both partners are pricing it.";
  });
  await f.say(f.agent.id, "What does the trip cost?");
  await f.until(() => f.messages().length === 2 && f.messages().every(message => f.record(message.id).status === "settled"), "both settled");
  // The sending turn still runs. Nothing is handed over, and waiting for it is not a failed attempt.
  await f.settle(1500);
  expect(f.turns.filter(turn => turn.agentId === f.agent.id)).toHaveLength(1);
  expect(f.messages().map(message => f.record(message.id).delivery!.attempts)).toEqual([0, 0]);
  release();
  const back = await f.turnOf(f.agent.id, 1);
  const [first] = f.messages().map(message => message.id);
  expect(back.delivered!.results!.map(result => [result.to, result.answer])).toEqual([["trip", "Flights cost 3000."], ["hotels", "Hotels cost 5000."]]);
  // Results of several partners come from the system, not from one of them.
  expect(first).toBeDefined(); expect(back.delivered!.from).toBe("system");
  await f.until(() => f.messages().every(message => f.record(message.id).status === "returned"), "returned");
  await f.settle(1500);
  expect(f.turns.filter(turn => turn.agentId === f.agent.id)).toHaveLength(2);
  // A turn's ending is known a moment before Router has recorded its answer for the owner.
  await f.until(async () => (await f.answers(f.agent.id)).length === 2, "answer to the owner");
  expect(await f.answers(f.agent.id)).toEqual(["Both partners are pricing it.", "Flights 3000, hotels 5000."]);
  // The answer of the turn that handed them over went the way the owner's own turn answers: recorded for the web.
  const batch = f.store(store => store.entries<{ id: string; status: string; reply: unknown; messageIds: string[] }>("partner_returns"))[0]!.value;
  expect(batch).toMatchObject({ status: "completed", reply: { connectionId: "web" }, messageIds: expect.arrayContaining(f.messages().map(message => message.id)) });
  expect((await f.service.runtime(f.agent.id)).extension!.sessions!.get(batch.id).reply).toMatchObject({ connectionId: "web", state: "web" });
}, 60_000);

it("continues after Mau restarts: a message whose partner is still working, and a result that was waiting for its sender", async () => {
  const f = await partnersFixture(cleanup);
  let finishPartner = () => {}, finishSender = () => {};
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") { await new Promise<void>(resolve => { finishPartner = resolve; }); return "Booked for May."; }
    if (turn.delivered?.results) return "It is booked for May.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Book the flights." } });
    await new Promise<void>(resolve => { finishSender = resolve; });
    return "Booking is under way.";
  });
  await f.say(f.agent.id, "Book the flights");
  await f.until(() => tripTurns(f)[0], "partner turn");
  const id = f.messages()[0]!.id;
  expect(f.record(id).status).toBe("running");
  // Mau stops while the partner's run and the sender's run are both still open at the Host.
  await f.restart();
  expect(f.record(id).status).toBe("running");
  finishPartner();
  await f.until(() => f.record(id).status === "settled", "settled after restart");
  expect(f.record(id).result).toMatchObject({ status: "completed", answer: "Booked for May." });
  // The result is known and its sender's turn still runs. Mau stops again before it could be handed over.
  await f.restart();
  await f.settle(1000);
  expect(f.record(id).status).toBe("settled");
  finishSender();
  const back = await f.turnOf(f.agent.id, 1);
  expect(back.text).toContain(f.answer(id, "Booked for May."));
  await f.until(() => f.record(id).status === "returned", "returned after restart");
  await f.until(async () => (await f.answers(f.agent.id)).length === 2, "answer to the owner");
  expect(await f.answers(f.agent.id)).toEqual(["Booking is under way.", "It is booked for May."]);
  expect(f.turns).toHaveLength(3);
}, 90_000);

it("delivers a partner's message as text that names its source to a runtime that takes no tool output", async () => {
  const f = await partnersFixture(cleanup, { runtime: { capabilities: { features: { "input.nativeItems": { status: "unsupported" } } } } });
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") return "Noted.";
    if (turn.delivered?.results) return "Passed on.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "The owner prefers window seats." } });
    return "Told the trip partner.";
  });
  await f.say(f.agent.id, "Tell trip I prefer window seats");
  const work = await f.until(() => tripTurns(f)[0], "partner turn"), record = f.record(f.messages()[0]!.id);
  expect(work.body.toolOutput).toBeUndefined();
  expect(work.body.input).toBe(JSON.stringify({ from: { partner: "helper" }, ...incoming(record) }));
  const back = await f.turnOf(f.agent.id, 1);
  expect(back.body.toolOutput).toBeUndefined();
  expect(back.body.input).toBe(JSON.stringify({ from: { partner: "trip" }, ...returned([{ ...f.record(record.id), status: "returning" }]) }));
}, 60_000);

it.each(["partners", "threads", "proactive_work"])("continues idle conversations after changing the %s tool definition", async changed => {
  const f = await partnersFixture(cleanup);
  let release: (() => void) | undefined;
  f.respond(async (turn: Turn) => { if (turn.text === "Take your time") await new Promise<void>(resolve => { release = resolve; }); return "Done."; });
  await f.say(f.agent.id, "Hello");
  const first = await f.turnOf(f.agent.id, 0);
  await f.until(async () => (await f.answers(f.agent.id)).length === 1, "first answer");
  // The session as an earlier release left it: Mau's record of its tools has another description, and nothing has compared it yet.
  f.store(store => {
    for (const { id, value } of store.entries<Array<{ name: string }>>("business_session_catalog"))
      store.set("business_session_catalog", id, value.map(tool => tool.name === changed ? { ...tool, description: "An earlier description." } : tool));
    for (const { id } of store.entries("business_session_instructions"))
      store.set("business_session_instructions", id, "Original session rules");
    store.delete("partner_rotations", "partners");
  });
  // A turn that runs is not cancelled for it: it keeps the session it has.
  await f.say(f.agent.id, "Take your time");
  const second = await f.turnOf(f.agent.id, 1);
  expect(second.body.sessionId).toBe(first.body.sessionId);
  expect(second.body.instructions).toBe("Original session rules");
  expect(f.store(store => store.get<{ agents: unknown[] }>("partner_rotations", "partners"))!.agents).toEqual([{ owner: "@alice:example.test", agentId: f.agent.id }]);
  await f.until(() => release, "running turn"); release!();
  await f.until(() => f.store(store => store.get<{ agents: unknown[] }>("partner_rotations", "partners"))!.agents.length === 0, "rotation");
  // The next turn opens a session with the current tools; the conversation is one history with a divider.
  await f.say(f.agent.id, "And now?");
  const third = await f.turnOf(f.agent.id, 2);
  expect(third.body.sessionId).not.toBe(first.body.sessionId);
  expect(third.told.continues).toContain("what was said before is in session");
  expect(third.body.tools.find((tool: {name:string}) => tool.name === "threads").inputSchema.properties.show).toBeDefined();
  expect(third.body.instructions).toContain(DEFAULT_AGENTS_MD);
  expect(third.body.tools.find((tool: { name: string }) => tool.name === "partners").description).toBe(PARTNERS_DESCRIPTION);
  expect((await f.events(f.agent.id)).filter(event => event.kind === "window")).toHaveLength(1);
  // It is done once: the session that began with the current description stays.
  await f.until(async () => (await f.answers(f.agent.id)).length === 3, "third answer");
  await f.say(f.agent.id, "Once more");
  expect((await f.turnOf(f.agent.id, 3)).body.sessionId).toBe(third.body.sessionId);
}, 60_000);

it("binds the selected recruit mode at creation and preserves owner settings and session reset checks", async () => {
  const f = await partnersFixture(cleanup, { runtimes: { "personal--bypass": { available: true, permissionVariant: { mode: "bypass", baseId: "personal" } } } });
  const end = f.hold();
  await f.say(f.agent.id, "Recruit an analyst");
  const first = await f.turnOf(f.agent.id);
  const recruit = { name: "analyst", duty: "Analyses reports" };
  expect(await first.call("partners", { recruit: { ...recruit, permissionMode: "bypass" } })).toMatchObject({ status: "recruited", partner: { permissionMode: "bypass" } });
  const analyst = f.partner("analyst");
  expect(f.mau.router.connections.configuration(analyst)?.host?.runtimeId).toBe("personal--bypass");
  expect(await first.call("partners", { configure: { name: "analyst", permissionMode: "default" } })).toMatchObject({ status: "configured", partner: { permissionMode: "default" } });
  expect(f.mau.environments.permissionMode(analyst.id)).toBe("default");
  end(first);
  const set = (permissionMode: string) => f.api(`/agents/${analyst.id}`, { permissionMode }, "alice", undefined, "PATCH");
  expect((await set("bypass")).status).toBe(200);
  expect((await set("default")).status).toBe(200);
  expect((await set("bypass")).status).toBe(200);
  f.respond(async () => "Completed");
  await f.say(analyst.id, "Hello");
  await f.until(async () => (await f.answers(analyst.id)).includes("Completed"), "reply");
  const refused = await set("default");
  expect(refused).toMatchObject({ status: 409, data: { error: "permission_session_restart_required", permissionSession: expect.any(String) } });
  expect((await f.api(`/agents/${analyst.id}`)).data.permissionMode).toBe("bypass");
  expect(f.mau.router.connections.configuration(analyst)?.host?.runtimeId).toBe("personal--bypass");
  const restart = (key: string) => f.api(`/agents/${analyst.id}`, { permissionMode: "default", restartPermissionSession: key }, "alice", undefined, "PATCH");
  expect((await restart("0".repeat(64))).status).toBe(409);
  expect((await restart(refused.data.permissionSession)).status).toBe(200);
  const host = f.mau.router.connections.configuration(analyst)?.host;
  expect(host?.runtimeId).toBe("personal");
  expect((await restart(refused.data.permissionSession)).status).toBe(200);
  expect(f.mau.router.connections.configuration(analyst)?.host?.instanceName).toBe(host?.instanceName);
  expect(await f.answers(analyst.id)).toContain("Completed");
  await f.say(analyst.id, "Hello again");
  const next = await f.turnOf(analyst.id, 1);
  expect(next.body.runtimeId).toBe("personal");
  expect(next.body.sessionId).not.toBe((await f.turnOf(analyst.id)).body.sessionId);
}, 60_000);

it("resets a direct recruit's used sessions only on the owner's confirmation in its recruiter's chat", async () => {
  const f = await partnersFixture(cleanup, { runtimes: { "personal--bypass": { available: true, permissionVariant: { mode: "bypass", baseId: "personal" } } } });
  const end = f.hold();
  await f.say(f.agent.id, "Recruit an analyst");
  const lead = await f.turnOf(f.agent.id);
  expect(await lead.call("partners", { recruit: { name: "analyst", duty } })).toMatchObject({ status: "recruited" });
  const analyst = f.partner("analyst");
  await f.say(analyst.id, "Remember this report");
  end(await f.turnOf(analyst.id), "Report saved");
  await f.until(async () => (await f.answers(analyst.id)).includes("Report saved"), "report saved");
  const configure = () => lead.call("partners", { configure: { name: "analyst", permissionMode: "bypass" } });
  const cards = async () => (await f.events(f.agent.id)).filter(e => e.kind === "card").map(e => e.card).filter(c => c.status === "pending");
  const answer = async (choiceId: string) => {
    const pending = await cards();
    expect(pending).toHaveLength(1);
    return f.web().answerCard(f.chat(f.agent.id), pending[0]!.cardId, { idempotencyKey: newIdempotencyKey(), choiceId });
  };
  expect(await configure()).toMatchObject({ status: "awaiting_owner_confirmation" });
  expect(await configure()).toMatchObject({ status: "awaiting_owner_confirmation" });
  expect(f.mau.environments.permissionMode(analyst.id)).toBe("default");
  expect(await answer("1")).toMatchObject({ status: "accepted" });
  await f.mau.partners.tick();
  expect(f.mau.environments.permissionMode(analyst.id)).toBe("default");
  expect(await configure()).toMatchObject({ status: "awaiting_owner_confirmation" });
  // Saving the active mode in the target's settings withdraws the outstanding request.
  expect((await f.api(`/agents/${analyst.id}`, { permissionMode: "default" }, "alice", undefined, "PATCH")).status).toBe(200);
  expect(await cards()).toHaveLength(0);
  expect(await configure()).toMatchObject({ status: "awaiting_owner_confirmation" });
  expect(await answer("0")).toMatchObject({ status: "accepted" });
  await f.until(() => f.mau.environments.permissionMode(analyst.id) === "bypass", "owner-confirmed mode");
  expect((await lead.call("partners", { roster: {} })).partners).toMatchObject([{ name: "analyst", permissionMode: "bypass" }]);
  expect(f.mau.environments.permissionMode(f.agent.id)).toBe("default");
  expect(await f.answers(analyst.id)).toContain("Report saved");
  end(lead);
}, 60_000);
