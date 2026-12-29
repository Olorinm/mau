import { afterEach, expect, it, vi } from "vitest";
import { noticeText } from "../../../src/partner-text.js";
import type { PartnerMessage } from "../../../src/partners.js";
import { partnersFixture, type PartnersFixture, type Turn } from "../../fixtures/partners.js";

// What happens to a result that cannot be handed to its sender at once, or that is a failure.
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const duty = "Plans the Korea trip and tracks its bookings";
const results = (f: PartnersFixture) => f.turns.filter(turn => turn.delivered?.results);
/** Rewrite a message's record as if time had passed. */
const rewrite = (f: PartnersFixture, id: string, change: (message: PartnerMessage) => PartnerMessage) =>
  f.store(store => store.set("partner_messages", id, change(store.get<PartnerMessage>("partner_messages", id)!)));
const due = (f: PartnersFixture, id: string) => {
  rewrite(f, id, message => ({ ...message, delivery: { ...message.delivery!, nextAttemptAt: new Date(0).toISOString() } }));
  // Rewriting the database bypassed the product transition that would otherwise schedule work.
  f.mau.partners.wake();
};

it("retries offline delivery with bounded backoff until the settlement expires", async () => {
  const f = await partnersFixture(cleanup);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") return "The answer is 42.";
    if (turn.delivered?.results) throw new Error("unexpected_delivery");
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "What is the answer?" } });
    return "Asked.";
  });
  const work = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  const submit = work.submit.bind(work);
  const refusals: string[] = [];
  vi.spyOn(work, "submit").mockImplementation(async input => {
    if (!input.eventId.startsWith("pr-")) return submit(input);
    refusals.push(input.eventId);
    throw new Error("host_offline");
  });
  await f.say(f.agent.id, "Ask trip");
  const id = (await f.until(() => f.messages()[0], "message")).id;
  const attempt = (n: number) => f.until(() => { const record = f.record(id); return record.delivery?.attempts === n && record.status !== "returning" ? record : undefined; }, `attempt ${n}`);
  /** Seconds from the start of hand-over `n` to the time the next one is due: the delay, plus how long that turn took to fail. */
  const delay = (n: number, record: PartnerMessage) => {
    const batch = f.store(store => store.entries<{ attempt: number; createdAt: string }>("partner_returns").map(entry => entry.value).find(value => value.attempt === n)!);
    return (Date.parse(record.delivery!.nextAttemptAt) - Date.parse(batch.createdAt)) / 1000;
  };
  const first = await attempt(1);
  expect(first).toMatchObject({ status: "settled", delivery: { attempts: 1, reason: "host_offline" } });
  const waits = [delay(1, first)];
  // Not before its time.
  await f.mau.partners.tick();
  expect(refusals).toHaveLength(1);
  for (let n = 2; n <= 7; n++) {
    due(f, id);
    const record = await attempt(n);
    expect(record.status).toBe("settled");
    waits.push(delay(n, record));
  }
  // 5 s, 15 s, 1 min, 5 min, 15 min, 1 h, 3 h after the attempts 1 to 7.
  expect(waits.map((seconds, index) => { const expected = [5, 15, 60, 300, 900, 3600, 10_800][index]!; return seconds >= expected && seconds < expected + 30; })).toEqual(Array(7).fill(true));
  due(f, id);
  expect(await attempt(8)).toMatchObject({ status: "settled", delivery: { attempts: 8, reason: "host_offline" }, result: { status: "completed", answer: "The answer is 42." } });
  expect(new Set(refusals).size).toBe(8);
  expect(refusals).toHaveLength(8);
  expect(results(f)).toHaveLength(0);
  due(f, id);
  expect(await attempt(9)).toMatchObject({ status: "settled", delivery: { attempts: 9, reason: "host_offline" } });
}, 120_000);

it("consumes a returned result once when Host cancels a long thread continuation at its deadline", async () => {
  const f = await partnersFixture(cleanup);
  f.respond(async turn => {
    if (turn.agentId !== f.agent.id) return "The answer is 42.";
    if (turn.delivered?.results) {
      // A deadline ends the Host run without an owner cancel request. Router reports failed.
      f.runs.get(turn.runId)!.record.status = "cancelled";
      return "";
    }
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "What is the answer?" } });
    return "Asked.";
  });
  const thread = await f.mau.partners.open("@alice:example.test", f.agent.id, "Ask trip", "deadline");
  const id = (await f.until(() => f.messages()[0], "message")).id;
  await f.until(() => f.record(id).status === "returned", "acknowledged");
  const record = f.record(id);
  expect(record).toMatchObject({ delivery: { via: "turn", reason: "run_cancelled" }, result: { status: "completed", answer: "The answer is 42." } });
  expect(results(f)[0]!.body.timeoutMs).toBeUndefined();
  expect(f.turns.filter(turn => !turn.delivered?.results).every(turn => turn.body.timeoutMs === undefined)).toBe(true);
  const work = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  expect(work.get(record.delivery!.batchId!)).toMatchObject({ status: "failed", runId: results(f)[0]!.runId });
  due(f, id);
  await f.mau.partners.tick();
  expect(results(f)).toHaveLength(1);
  expect((await f.thread(f.agent.id, thread.id)).filter(e => e.kind === "message" && e.display?.partnerResults)).toHaveLength(1);
}, 45_000);

it("reconciles an accepted return after a lost acknowledgement without submitting another batch", async () => {
  const f = await partnersFixture(cleanup);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const work = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  const submit = work.submit.bind(work);
  vi.spyOn(work, "submit").mockImplementation(async input => {
    const accepted = await submit(input);
    if (input.eventId.startsWith("pr-")) throw new Error("lost_ack");
    return accepted;
  });
  f.respond(async turn => {
    if (turn.agentId !== f.agent.id) return "Done.";
    if (turn.delivered?.results) return "Noted.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Check." } });
    return "Asked.";
  });
  await f.say(f.agent.id, "Check with trip");
  await f.until(() => f.messages()[0]?.status === "returned", "acknowledged");
  expect(results(f)).toHaveLength(1);
  expect(results(f)[0]!.body.timeoutMs).toBeUndefined();
  expect(f.record(f.messages()[0]!.id).delivery).toMatchObject({ attempts: 0, via: "turn" });
}, 45_000);

it("drops a result that could not be handed over for 48 hours and keeps it readable", async () => {
  const f = await partnersFixture(cleanup);
  let release = () => {};
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") return "The answer is 42.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "What is the answer?" } });
    await new Promise<void>(resolve => { release = resolve; });
    return "Done.";
  });
  await f.say(f.agent.id, "Ask trip");
  const id = (await f.until(() => f.messages()[0], "message")).id;
  await f.until(() => f.record(id).status === "settled", "settled");
  const settledAt = new Date(Date.now() - 47 * 3_600_000).toISOString();
  rewrite(f, id, message => ({ ...message, result: { ...message.result!, settledAt } }));
  await f.mau.partners.tick();
  expect(f.record(id).status).toBe("settled");
  rewrite(f, id, message => ({ ...message, result: { ...message.result!, settledAt: new Date(Date.now() - 48 * 3_600_000 - 1000).toISOString() } }));
  await f.until(() => f.record(id).status === "dropped", "dropped");
  expect(f.record(id)).toMatchObject({ delivery: { attempts: 0, reason: "undelivered_after_48_hours" }, result: { answer: "The answer is 42." } });
  release();
  expect(results(f)).toHaveLength(0);
  expect((await f.api("/partners/messages")).data.data).toMatchObject([{ id, status: "dropped", result: { answer: "The answer is 42." } }]);
}, 60_000);

it("wakes a sender three times in a row for failures, then leaves the owner a notice instead", async () => {
  const f = await partnersFixture(cleanup);
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") throw new Error("tool_crashed");
    if (!turn.delivered?.results) await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Try the booking" } });
    return "Trying.";
  });
  await f.say(f.agent.id, "Book it");
  await f.until(() => f.messages().length === 4 && f.messages().every(message => f.record(message.id).status === "returned"), "four failures", 3000);
  // One owner turn and three turns that handed a failure over. The fourth failure woke nobody.
  expect(results(f)).toHaveLength(3); expect(f.turns.filter(turn => turn.agentId === f.agent.id)).toHaveLength(4);
  const records = f.messages().map(message => f.record(message.id)).sort((a, b) => a.origin.chain - b.origin.chain);
  expect(records.map(record => [record.result!.status, record.delivery!.via])).toEqual([["failed", "turn"], ["failed", "turn"], ["failed", "turn"], ["failed", "notice"]]);
  expect(results(f)[0]!.text).toContain('"status":"failed","error":"tool_crashed"'); expect(results(f)[0]!.text).toContain(f.answer(records[0]!.id, "(no answer)"));
  expect(records[3]!.delivery).toMatchObject({ reason: "failure_wake_limit" });
  const notices = (await f.events(f.agent.id)).filter(event => event.kind === "notice").map(event => event.text);
  expect(notices).toEqual([noticeText([records[3]!])]);
  expect(notices[0]).toContain("trip：failed (tool_crashed)");
  // The owner's next message starts over.
  await f.say(f.agent.id, "Try once more");
  await f.until(() => results(f).length === 4, "woken again", 2000);
}, 120_000);

it("tells the sender when the outcome of a partner's turn is unknown, and that a deleted partner did not answer", async () => {
  const f = await partnersFixture(cleanup);
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") throw Object.assign(new Error("connection_lost"), { outcomeUnknown: true });
    if (turn.delivered?.results) return "Reported.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Pay the deposit." } });
    return "Asked.";
  });
  await f.say(f.agent.id, "Pay the deposit");
  const id = (await f.until(() => f.messages()[0], "message")).id;
  // Router may find a run again after an interrupted submission, so an unknown outcome is not reported at once.
  await f.until(() => f.record(id).unknownSince, "seen as unknown", 3000);
  expect(f.record(id).status).toBe("running"); expect(results(f)).toHaveLength(0);
  // It has lasted two minutes.
  rewrite(f, id, message => ({ ...message, unknownSince: new Date(Date.now() - 121_000).toISOString() }));
  const back = await f.until(() => results(f)[0], "unknown outcome", 3000);
  // Nothing is done again in the partner's place; the sender decides with the owner.
  expect(back.text).toContain('"status":"unknown","error":"host_outcome_unknown"');
  expect(f.record(id).result).toMatchObject({ status: "unknown", answer: "" });
  expect(f.turns.filter(turn => f.name(turn.agentId) === "trip")).toHaveLength(1);
  await f.until(() => f.record(id).status === "returned", "returned");
  // A partner that is deleted while a message waits for it: the sender gets a failure, not silence.
  // The message is durable before the tool response reaches the scripted sender.
  const hold = Promise.withResolvers<void>();
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return "Reported.";
    await turn.call("partners", { recruit: { name: "second", duty: "Second partner" } });
    const sent = await turn.call("partners", { message: { to: "second", text: "Wait for me." } });
    await hold.promise;
    return sent.messageId;
  });
  await f.say(f.agent.id, "Ask a second partner");
  const second = await f.until(() => f.messages().find(message => message.to.name === "second"), "second message");
  f.mau.partners.forget("@alice:example.test", second.to.id);
  expect(f.record(second.id)).toMatchObject({ status: "settled", result: { status: "failed", error: "partner_deleted" } });
  hold.resolve();
  const failure = await f.until(() => results(f)[1], "failure handed over");
  expect(failure.text).toContain('"status":"failed","error":"partner_deleted"');
}, 90_000);

it("settles a message whose turn ended without an entry in the settlement feed", async () => {
  // The feed is the usual way an ending is learned. A release without the feed that ran in between (a rollback and a
  // roll forward) ends turns without recording them there; the message is then settled from its work event.
  const f = await partnersFixture(cleanup);
  let release = () => {};
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") { await new Promise<void>(resolve => { release = resolve; }); return "Done meanwhile."; }
    if (turn.delivered?.results) return "Reported.";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Do it." } });
    return "Asked.";
  });
  await f.say(f.agent.id, "Ask trip");
  const id = (await f.until(() => f.messages()[0], "message")).id, trip = f.partner("trip");
  await f.until(() => f.turns.some(turn => turn.agentId === trip.id), "partner turn");
  // The reader's cursor is already past everything this agent's feed will hold.
  f.store(store => store.set("partner_cursors", trip.id, 1_000_000));
  release();
  const back = await f.until(() => results(f)[0], "handed over", 3000);
  expect(back.text).toContain(f.answer(id, "Done meanwhile."));
  expect(f.record(id).result).toMatchObject({ status: "completed", answer: "Done meanwhile." });
}, 60_000);

it("keeps active partner work and active returns after 48 hours", async () => {
  const f = await partnersFixture(cleanup);
  let holdReturn = false;
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") { if (turn.text.includes("never")) await new Promise(() => {}); return "Answered."; }
    if (turn.delivered?.results) { if (holdReturn) await new Promise(() => {}); return "Reported."; }
    if (!f.partner("trip")) await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: turn.text.includes("never") ? "This is never answered." : "Answer this." } });
    return "Asked.";
  });
  await f.say(f.agent.id, "Ask what is never answered");
  const stuck = (await f.until(() => f.messages()[0], "message")).id, trip = f.partner("trip");
  const work = await f.turnOf(trip.id);
  expect(f.record(stuck).status).toBe("running");
  // 47 hours is not yet too long; 48 hours and a second is.
  rewrite(f, stuck, message => ({ ...message, createdAt: new Date(Date.now() - 47 * 3_600_000).toISOString() }));
  await f.mau.partners.tick();
  expect(f.record(stuck).status).toBe("running");
  rewrite(f, stuck, message => ({ ...message, createdAt: new Date(Date.now() - 48 * 3_600_000 - 1000).toISOString() }));
  await f.mau.partners.tick();
  expect(f.record(stuck).status).toBe("running");
  expect(f.runs.get(work.runId)!.record.status).toBe("running");
  expect(results(f)).toHaveLength(0);
  holdReturn = true;
  await f.say(f.agent.id, "Ask again");
  const second = await f.until(() => f.messages().find(message => message.text === "Answer this."), "second message");
  const handing = await f.until(() => results(f)[0], "second hand-over");
  expect(f.record(second.id).status).toBe("returning");
  const batch = f.store(store => store.entries<{ id: string; createdAt: string; messageIds: string[] }>("partner_returns").find(entry => entry.value.messageIds.includes(second.id))!.value);
  f.store(store => store.set("partner_returns", batch.id, { ...batch, createdAt: new Date(Date.now() - 48 * 3_600_000 - 1000).toISOString() }));
  await f.mau.partners.tick();
  expect(f.record(second.id).status).toBe("returning");
  expect(f.runs.get(handing.runId)!.record.status).toBe("running");
}, 90_000);

it("wakes both sides of an early settlement without any 60s fallback firing", async () => {
  const fallbacks = { armed: 0, fired: 0 };
  for (const name of ["setTimeout", "setInterval"] as const) {
    const original = globalThis[name];
    vi.stubGlobal(name, (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
      if (ms !== 60_000) return original(callback, ms, ...args);
      fallbacks.armed++;
      return original((...params) => { fallbacks.fired++; callback(...params); }, ms, ...args);
    });
  }
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 });
  const release = Promise.withResolvers<string>();
  f.respond(async turn => {
    if (turn.agentId !== f.agent.id) return "Early result";
    if (turn.delivered?.results) return "Collected";
    await turn.call("partners", { recruit: { name: "trip", duty } });
    await turn.call("partners", { message: { to: "trip", text: "Check." } });
    return release.promise;
  });
  await f.say(f.agent.id, "Ask trip");
  await f.until(() => f.messages()[0]?.status === "settled", "early settlement");
  expect(results(f)).toHaveLength(0);
  expect(f.changes.pending).toBe(1);
  release.resolve("Asked");
  await f.until(async () => (await f.answers(f.agent.id)).includes("Collected"), "returned");
  expect(await f.answers(f.agent.id)).toEqual(["Asked", "Collected"]);
  expect(results(f)).toHaveLength(1);
  expect(fallbacks.armed).toBeGreaterThanOrEqual(5);
  expect(fallbacks.fired).toBe(0);
});

it.each([false, true])("the original worker sweep recovers a missed terminal (legacy Host %s)", async oldHost => {
  const f = await partnersFixture(cleanup, { oldHost });
  const end = f.hold();
  await f.say(f.agent.id, "Hold");
  const turn = await f.turnOf(f.agent.id);
  const sessions = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  const calls = vi.spyOn(sessions.host, "calls");
  await f.until(() => calls.mock.calls.length, "worker observed running");
  expect(oldHost ? f.changes.requests === 0 : f.changes.pending === 1).toBe(true);
  f.changes.drop = true;
  end(turn, "Recovered");
  await f.until(async () => (await f.answers(f.agent.id)).includes("Recovered"), "periodic repair");
  expect(f.turns).toHaveLength(1);
}, 8_000);

it("expires a product card on its deadline with a 60s dispatch fallback and no status reader", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 });
  const sessions = (await f.service.runtime(f.agent.id)).extension!.sessions!;
  const { cardId } = sessions.request({ eventId: "deadline", kind: "approval", title: "Approval", text: "Publish?",
    choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], expiresAt: new Date(Date.now() + 250).toISOString() });
  const status = () => sessions.communication.ledger.cardRecord(cardId)?.status;
  expect(status()).toBe("pending");
  await f.until(() => status() === "expired", "expiry", 2500);
}, 5000);

it("relays a native final that preceded the public alias with all sweeps set to 60s", async () => {
  const f = await partnersFixture(cleanup, { fallbackMs: 60_000 }), end = f.hold(), id = f.agent.id;
  await f.say(id, "Start");
  const turn = await f.turnOf(id);
  await f.until(() => f.store(store => store.get("native_relay_cursors", id)), "relay started");
  const event = { type: "session.notification", method: "chat", sessionId: turn.body.sessionId, threadId: "background",
    params: { runId: "native-reply", state: "final", message: { text: "Background result" } } };
  f.background(event);
  await f.until(() => f.store(store => store.entries("native_relay_pending").length), "unmapped reply");
  expect(await f.answers(id)).toEqual([]);
  end(turn, "Owner result");
  const notices = async () => (await f.events(id)).filter(e => e.kind === "notice" && e.text === "Background result");
  await f.until(async () => (await notices()).length, "native relay");
  f.background(event);
  await f.until(() => f.store(store => store.get<{ cursor: number }>("native_relay_cursors", id)?.cursor === 2), "duplicate read");
  expect(await f.answers(id)).toEqual(["Owner result"]);
  expect(await notices()).toHaveLength(1);
}, 10_000);
