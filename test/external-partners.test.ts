import { afterEach, expect, it, vi } from "vitest";
import { EXTERNAL_PARTNERS, NEXT, OWNER_APPROVAL, PARTNERS_DESCRIPTION, contextText, externalIncoming } from "../src/partner-text.js";
import { ledgerApi, newIdempotencyKey } from "../web/src/api/ledger";
import { HOST_LINK_ENROLL_PATH, HOST_LINK_SOCKET_PATH } from "@agent-router/server";
import { pairCommand } from "../src/external-partners.js";
import { HOST_LINK_PATHS } from "../src/deploy/host-links.js";
import type { PartnerMessage } from "../src/partners.js";
import { linkComputer } from "./fixtures/host-links.js";
import { root } from "./fixtures/mau.js";
import { partnersFixture, type PartnersFixture, type Turn } from "./fixtures/partners.js";

// Partners that are agents on the owner's own computers: Mau sends them messages, takes their replies, and nothing else.
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const refused = { status: 409, data: { error: "not_available_for_external_partner" } };
const call = async (f: { base: string }, method: string, path: string, body?: unknown) => {
  const response = await fetch(f.base + root + path, { method, headers: { authorization: "Bearer alice", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, data: response.status === 204 ? null : await response.json() as any };
};
const CODE = /^[0-9A-Z]{4}-[0-9A-Z]{4}$/;
/** A partner on the owner's computer, created through the API and paired with a computer that is connected. */
async function paired(f: PartnersFixture, name = "laptop-agent", duty = "Works on the owner's laptop") {
  const created = await f.api("/agents", { name, kind: "external", duty });
  expect(created.status).toBe(201);
  const computer = await linkComputer(f.base, created.data.pairing.code, cleanup);
  await f.until(async () => (await f.api(`/agents/${created.data.agent.id}`)).data.connection === "online", "paired and connected");
  return { id: created.data.agent.id as string, computer };
}
const fixture = () => partnersFixture(cleanup);
const partnerView = async (f: PartnersFixture, id: string) => (await f.api("/partners")).data.data.find((partner: any) => partner.id === id);

it("creates a partner in one of three forms; one on the owner's computer waits for its pairing", async () => {
  const f = await fixture();
  // One form at a time, and an agent that is not the owner's own cannot be created yet.
  for (const body of [{ name: "x", kind: "external", profileId: "cloud" }, { name: "x", kind: "external", shareWith: f.agent.id }, { name: "x", kind: "other" }, { name: "x" },
    { name: "x", kind: "external", ownership: "anyone" }, { name: "x", kind: "external", kernel: "codex" }])
    expect(await f.api("/agents", body), JSON.stringify(body)).toEqual({ status: 400, data: { error: "invalid_request" } });
  expect(await f.api("/agents", { name: "theirs", kind: "external", ownership: "other" })).toEqual({ status: 400, data: { error: "external_ownership_not_supported" } });
  expect(f.service.agents("@alice:example.test").map(agent => agent.name)).toEqual(["helper"]);

  const created = await f.api("/agents", { name: "laptop-agent", kind: "external", duty: "Works on the owner's laptop" });
  expect(created.status).toBe(201);
  expect(created.data).toMatchObject({ agent: { name: "laptop-agent" }, kind: "external", ownership: "owner", connection: "pairing", device: null, host: null, environment: null, kernel: null,
    duty: "Works on the owner's laptop", pairing: { code: expect.stringMatching(CODE), expiresAt: expect.any(String) } });
  const { code } = created.data.pairing;
  expect(created.data.pairing.command).toBe(`agent-host link --config host.json --url http://127.0.0.1 --code ${code}`);
  // Only the answer of a request that makes a code has it.
  const id = created.data.agent.id;
  expect(JSON.stringify([(await f.api(`/agents/${id}`)).data, (await f.api("/agents")).data, (await f.api("/devices")).data])).not.toContain(code);
  // The same request again leaves the partner as it is; its duty is fixed, and it never gets an environment.
  expect((await f.api("/agents", { name: "laptop-agent", kind: "external", duty: "Works on the owner's laptop" })).data.agent.id).toBe(id);
  expect(await f.api("/agents", { name: "laptop-agent", kind: "external", duty: "Another duty" })).toEqual({ status: 409, data: { error: "agent_duty_immutable" } });
  expect(await f.api("/agents", { name: "laptop-agent", profileId: "cloud" })).toEqual(refused);
  expect(await f.api("/agents", { name: "laptop-agent", shareWith: f.agent.id })).toEqual(refused);
  // A partner that has an environment does not become one on a computer, and nothing runs in a computer's place.
  expect(await f.api("/agents", { name: "helper", kind: "external" })).toEqual({ status: 409, data: { error: "partner_not_external" } });
  expect((await f.api("/agents", { name: "scout", shareWith: id })).status).toBe(409);
  expect(f.creates).toBe(1);
  expect((await f.api(`/agents/${f.agent.id}`)).data).toMatchObject({ kind: "managed", environment: { state: "ready" } });
  expect((await f.api(`/agents/${f.agent.id}`)).data).not.toHaveProperty("device");
  expect(f.mau.router.hostLinks.list("@alice:example.test")).toEqual([]);
}, 60_000);

it("shows the paired computer, replaces it when another pairs, and ends the pairing on request", async () => {
  const f = await fixture(), links = f.mau.router.hostLinks, alice = "@alice:example.test";
  const { id, computer } = await paired(f);
  const link = links.get(id)!;
  const device = { id: computer.linkId, name: "laptop", platform: "darwin", kernel: "claude", online: true, pairedAt: link.createdAt, lastOnlineAt: expect.any(String) };
  expect((await f.api(`/agents/${id}`)).data).toMatchObject({ kind: "external", ownership: "owner", connection: "online", kernel: "claude", host: { runtimeId: "local" }, environment: null, device });
  expect((await f.api(`/agents/${id}/device`)).data).toEqual({ ownership: "owner", connection: "online", device });
  expect((await f.api("/devices")).data).toEqual({ data: [{ partner: { id, name: "laptop-agent" }, ownership: "owner", connection: "online", device }] });
  expect(await f.api(`/agents/${f.agent.id}/device`)).toEqual({ status: 409, data: { error: "partner_not_external" } });
  expect((await call(f, "DELETE", `/agents/${f.agent.id}/device`)).status).toBe(409);
  expect((await f.api(`/agents/${id}/device`, undefined, "bob")).status).toBe(404);
  // The binding is the link's own, which Router resolves; Mau's Host provider never serves one.
  expect(f.mau.router.connections.configuration(f.service.agent(id))!.host).toMatchObject({ binding: `link:${computer.linkId}`, runtimeId: "local", instructions: "" });
  expect(() => f.mau.environments.assertReady(id, `link:${computer.linkId}`)).toThrow("environment_not_ready");

  computer.disconnect();
  await f.until(async () => (await f.api(`/agents/${id}`)).data.connection === "offline", "offline");
  expect((await f.api(`/agents/${id}`)).data).toMatchObject({ device: { online: false }, host: { runtimeId: "local" } });
  expect(await partnerView(f, id)).toMatchObject({ status: "offline", external: true, kernel: "claude" });

  // A new code replaces an unused one, and the computer that pairs with it replaces the one paired before.
  const first = (await f.api(`/agents/${id}/device/pair`, {})).data, second = (await f.api(`/agents/${id}/device/pair`, {})).data;
  expect(second).toEqual({ code: expect.stringMatching(CODE), expiresAt: expect.any(String), command: pairCommand("http://127.0.0.1", second.code) });
  await expect(linkComputer(f.base, first.code, cleanup)).rejects.toThrow("host_link_code_invalid");
  const desktop = await linkComputer(f.base, second.code, cleanup, { name: "desktop", platform: "win32", runtime: { id: "work", kernel: "codex" } });
  await f.until(async () => (await f.api(`/agents/${id}`)).data.host?.runtimeId === "work", "second computer");
  expect(links.list(alice).map(item => item.id)).toEqual([desktop.linkId]);
  expect((await f.api(`/agents/${id}`)).data).toMatchObject({ connection: "online", kernel: "codex", device: { id: desktop.linkId, name: "desktop", platform: "win32", kernel: "codex" } });
  expect(await computer.connect()).toBe(false);

  expect((await call(f, "DELETE", `/agents/${id}/device`)).status).toBe(204);
  expect(links.list(alice)).toEqual([]);
  expect((await f.api(`/agents/${id}`)).data).toMatchObject({ kind: "external", connection: "pairing", device: null, host: null, kernel: null });
  expect(await desktop.connect()).toBe(false);
  // A link ended through Router's own route leaves the partner waiting for a pairing as well.
  const again = await linkComputer(f.base, (await f.api(`/agents/${id}/device/pair`, {})).data.code, cleanup);
  await f.until(async () => (await f.api(`/agents/${id}`)).data.host, "paired again");
  links.revoke(alice, again.linkId);
  await f.until(async () => (await f.api(`/agents/${id}`)).data.host === null, "revoked");
  expect((await f.api(`/agents/${id}`)).data.connection).toBe("pairing");
}, 60_000);

it("gives a partner on the owner's computer nothing of Mau's: no memory, skills, connectors, model, environment or schedule", async () => {
  const f = await fixture();
  const { id } = await paired(f);
  const agent = `/agents/${id}`;
  for (const [method, path, body] of [
    ["GET", "/memory"], ["POST", "/memory", { action: "add", content: "prefers tea" }], ["GET", "/memory/mutations"], ["POST", "/memory/mutations/seen", { through: 1 }],
    ["POST", "/memory/search", { query: "tea" }], ["POST", "/memory/history/import", { sessionId: "s" }], ["GET", "/memory/pending"],
    ["POST", "/native/discover", {}], ["GET", "/native/skills"], ["POST", "/native/skills", { path: "/skills/x", enabled: true }], ["GET", "/native/memory"],
    ["GET", "/work-sessions/s/memory"], ["POST", "/work-sessions/s/memory", { mode: "enabled" }],
    ["GET", "/connectors"], ["PUT", "/connectors", { connections: [] }], ["PUT", "/connectors", { connections: ["github"] }],
    ["GET", "/model-settings"], ["PUT", "/model-settings", { model: "large" }], ["GET", "/instructions"],
    ["GET", "/environment"], ["POST", "/environment", { profileId: "cloud" }], ["POST", "/environment/replace", { profileId: "cloud", expectedOperationId: id }],
    ["POST", "/environment/rollback", { expectedOperationId: id }], ["POST", "/environment/pause", {}], ["POST", "/environment/resume", {}], ["POST", "/environment/destroy", {}],
    ["POST", "/environment/reconcile", {}], ["POST", "/ssh", { publicKey: "ssh-ed25519 AAAA" }],
  ] as const) expect(await call(f, method, agent + path, body), `${method} ${path}`).toEqual(refused);
  // No cloud environment was made for it: the fixture's own partner has the only one.
  expect(f.creates).toBe(1);
  expect(f.cloud.size).toBe(1);
  // Nothing is scheduled at it.
  const rule = { name: "Morning check", goal: "Check the inbox.", schedule: { type: "daily", at: "09:00" }, timeZone: "Asia/Shanghai", connections: [] };
  const target = async (agentId: string) => (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  expect(await f.api("/proactive", { ...rule, agentId: id, targetSessionId: await target(id) })).toEqual(refused);
  expect((await f.api("/proactive")).data.data).toEqual([]);
  // The same routes still work for a partner in an environment.
  expect((await f.api(`/agents/${f.agent.id}/memory`)).status).toBe(200);
  expect((await call(f, "PUT", `/agents/${f.agent.id}/connectors`, { connections: [] })).status).toBe(200);
  // What stays: the partner itself, its dismissal and its computer.
  expect((await f.api(agent)).status).toBe(200);
  expect((await f.api(agent + "/device")).status).toBe(200);
}, 60_000);

it("runs the owner's turn at the computer as text only, without Mau's Host, and still shows it working", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  let end!: (answer: string) => void;
  computer.respond(() => new Promise<string>(resolve => { end = resolve; }));
  await f.say(id, "Rename the photos in ~/Pictures");
  const turn = await f.until(() => computer.turns[0], "turn at the computer");
  // A direct owner message carries just its text. The computer supplies its own instructions and tools.
  expect(turn.body.input).toBe("Rename the photos in ~/Pictures");
  for (const field of ["instructions", "tools", "toolOutput", "inputItems", "attachments", "settings", "admission"]) expect(turn.body[field] || undefined, field).toBeUndefined();
  expect(computer.refused).toEqual([]);
  // Mau's Host does not see the run; that the partner is working is read from Router.
  expect(await partnerView(f, id)).toMatchObject({ status: "working", external: true });
  end("Done on the laptop.");
  expect(await f.until(async () => (await f.answers(id))[0], "answer")).toBe("Done on the laptop.");
  await f.until(async () => (await partnerView(f, id)).status === "idle", "idle again");
  // Nothing of the turn went into Mau's history, memory or review records.
  await f.settle(300);
  f.store(store => {
    for (const collection of ["employee_completed_turns", "employee_session_aliases", "business_session_memory", "business_session_catalog", "business_turn_inputs", "business_runs", "partner_activity"])
      expect(store.entries<unknown>(collection).filter(entry => entry.id.includes(id) || JSON.stringify(entry.value).includes(id)), collection).toEqual([]);
  });
  // The fixture's own partner still gets everything.
  f.respond(() => "Hello.");
  await f.say(f.agent.id, "Hi");
  const own = await f.turnOf(f.agent.id);
  expect(own.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["channel", "partners", "memory", "session_search", "proactive_work"]);
  expect(own.body.instructions).toContain("Work carefully.");
}, 60_000);

it("keeps a message for a computer that is off until it is back, and says offline meanwhile", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  computer.disconnect();
  await f.until(async () => (await f.api(`/agents/${id}`)).data.connection === "offline", "offline");
  await f.say(id, "Are you there?");
  f.respond(async (turn: Turn) => JSON.stringify(await turn.call("partners", { action: "message", to: "laptop-agent", intent: "ask", text: "Which files changed today?" })));
  await f.say(f.agent.id, "Ask the laptop");
  const receipt = JSON.parse(await f.until(async () => (await f.answers(f.agent.id))[0], "receipt"));
  expect(receipt).toMatchObject({ status: "sent", to: "laptop-agent", intent: "ask", expectsReply: true, next: NEXT.offline });
  await f.settle(1500);
  expect(computer.turns).toEqual([]);
  expect(f.messages()).toMatchObject([{ id: receipt.messageId, status: "running" }]);
  // Waiting for it does not make it working.
  expect(await partnerView(f, id)).toMatchObject({ status: "offline", waiting: { messages: 1 } });

  expect(await computer.connect()).toBe(true);
  await f.until(() => computer.turns.length === 2, "both turns once the computer is back");
  const inputs = computer.turns.map(turn => turn.body.input as string);
  expect(inputs).toContain("Are you there?");
  // A partner's message is delivered as an object that names its sender, and Mau's part says the rest.
  const delivered = inputs.find(input => input !== "Are you there?")!;
  expect(delivered).toBe(JSON.stringify({ from: { partner: "helper" }, ...externalIncoming(f.record(receipt.messageId)) }));
  await f.until(() => f.messages()[0]?.status === "returned", "reply back at the sender");
}, 60_000);

it("lets the main partner relay, ask and inform a partner on the owner's computer, and brings its reply back", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  computer.respond(turn => turn.body.input.includes("budget") ? "The budget file says 20000." : "Noted.");
  const said: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return `Passing on: ${turn.delivered.results[0].answer}`;
    said.roster = await turn.call("partners", { action: "roster" });
    said.inform = await turn.call("partners", { action: "message", to: "laptop-agent", intent: "inform", text: "The trip moved to June." });
    said.relay = await turn.call("partners", { action: "message", to: "laptop-agent", intent: "relay", text: "The owner asks: what is the budget?" });
    said.recruit = await turn.call("partners", { action: "recruit", name: "laptop-agent", duty: "Works on the owner's laptop" });
    return "Asked the laptop.";
  });
  await f.say(f.agent.id, "What is my budget?");
  await f.until(() => said.recruit, "calls");
  // The conversation was shown that this partner is on the owner's own computer; how to write to one is in the tool's description.
  expect((await f.turnOf(f.agent.id)).told.partners).toBe('The owner\'s other partners (you are "helper"):\n- laptop-agent, on the owner\'s own computer: "Works on the owner\'s laptop"');
  // The roster marks it and says what its statuses mean.
  expect(said.roster.partners).toMatchObject([{ name: "laptop-agent", external: true, status: "idle", kernel: "claude", model: "default", effort: "default", duty: "Works on the owner's laptop" }]);
  expect(said.roster.externalNote).toBe(EXTERNAL_PARTNERS);
  expect(said.inform).toMatchObject({ status: "recorded", expectsReply: false });
  expect(said.relay).toMatchObject({ status: "sent", expectsReply: true }); expect(said.relay).not.toHaveProperty("next");
  expect(said.recruit).toMatchObject({ isError: true, error: "partner_name_taken" });

  // The computer gets the message with who sent it and where the answer goes, and the note left before it.
  const turn = await f.until(() => computer.turns[0], "turn at the computer");
  const message = f.record(said.relay.messageId), note = f.record(said.inform.messageId), input = turn.body.input as string;
  expect(JSON.parse(input)).toEqual({ from: { partner: "helper" }, ...externalIncoming(message, [note]) });
  expect(JSON.parse(input)).toMatchObject({ notes: [{ from: "helper", sent: note.createdAt, text: "The trip moved to June." }], message: "The owner asks: what is the budget?" });
  expect(computer.refused).toEqual([]);
  expect(message).toMatchObject({ sentTo: { kernel: "claude", model: null, effort: null }, grants: { connections: [] } });
  // The note was carried by that message, once.
  await f.until(() => f.record(said.inform.messageId).status === "seen", "inform read");
  // The reply returns to the conversation the message was sent from, as a turn of the sender.
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(answer => answer.startsWith("Passing on")), "reply")).toContain("The budget file says 20000.");
  const returned = await f.until(() => f.messages().find(item => item.id === said.relay.messageId && item.status === "returned"), "handover recorded");
  expect(returned).toMatchObject({ status: "returned", result: { status: "completed", answer: "The budget file says 20000." } });

  // An inform alone waits: the owner's own message does not carry it, the next message of a partner does.
  const profile = "/agents/" + id, before = (await f.api(profile)).data;
  const history = (await f.events(id)).map(event => event.eventId);
  expect(history.length).toBeGreaterThan(0);
  const edit = (change: unknown) => call(f, "PATCH", profile, change);
  expect(await edit({ name: f.agent.name, duty: "rejected" })).toMatchObject({ status: 409, data: { error: "partner_name_taken" } });
  expect((await f.api(profile)).data.duty).toBe(before.duty);
  expect((await edit({ duty: null })).data.duty).toBeNull();
  for (const change of [{}, { name: "   " }, { duty: "a\nb" }]) expect((await edit(change)).status).toBe(400);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await edit({ name: "Mac", duty: "Works on my Mac" })).toMatchObject({ status: 200,
      data: { agent: { id, name: "Mac", address: before.agent.address }, duty: "Works on my Mac", connection: "online",
        device: { id: before.device.id, pairedAt: before.device.pairedAt } } });
  }
  expect(await partnerView(f, id)).toMatchObject({ name: "Mac", duty: "Works on my Mac", external: true });
  expect((await f.events(id)).map(event => event.eventId)).toEqual(expect.arrayContaining(history));
  f.respond(async (turn: Turn) => { said.later = await turn.call("partners", { action: "message", to: "Mac", intent: "inform", text: "The hotel is booked." }); return "Told it."; });
  await f.say(f.agent.id, "Tell the laptop the hotel is booked");
  await f.until(() => said.later, "second inform");
  await f.say(id, "What do you know?");
  const owners = await f.until(() => computer.turns[1], "the owner's turn");
  expect(owners.body.input.split("\n")[0]).toBe("What do you know?");
  expect(owners.body.input).not.toContain("The hotel is booked.");
  await f.until(async () => (await f.answers(id)).length === 2, "the owner's turn ended");
  expect(f.record(said.later.messageId).status).toBe("queued");
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return "Passed on again.";
    said.ask = await turn.call("partners", { action: "message", to: "Mac", intent: "ask", text: "Which hotel?" });
    return "Asked.";
  });
  await f.say(f.agent.id, "Ask the laptop which hotel");
  const carried = await f.until(() => computer.turns[2], "turn carrying the note");
  expect(JSON.parse(carried.body.input)).toEqual({ from: { partner: "helper" }, ...externalIncoming(f.record(said.ask.messageId), [f.record(said.later.messageId)]) });
  expect(carried.body.input).not.toContain("The trip moved to June.");
  await f.until(() => f.record(said.later.messageId).status === "seen", "second inform read");
}, 60_000);

/** helper asks the laptop to do something its kernel asks the owner about; the helper's turn waits and reports what it was told. */
async function askedForApproval(f: PartnersFixture, deadlineMs?: number) {
  const { id, computer } = await paired(f);
  computer.respond(async turn => (await turn.approve("rm -rf build", deadlineMs)).decision === "accept" ? "Removed build." : "Left build alone.");
  const said: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return `Passing on: ${turn.delivered.results[0].answer}`;
    said.sent = await turn.call("partners", { action: "message", to: "laptop-agent", intent: "relay", text: "Remove the build directory." });
    said.wait = await turn.call("partners", { action: "wait", messageIds: [said.sent.messageId], timeoutSeconds: 30 });
    said.roster = await turn.call("partners", { action: "roster" });
    return "Waiting for your approval.";
  });
  await f.say(f.agent.id, "Clean the laptop's build");
  await f.until(() => said.roster, "the sender was told");
  const cards = async (agentId: string) => (await f.events(agentId)).flatMap(event => event.kind === "card" ? [event.card] : []);
  const own = (await f.until(async () => (await cards(id))[0], "the laptop's own card"));
  const copy = await f.until(async () => (await cards(f.agent.id)).find(card => card.display?.partnerApproval), "the card where the message came from");
  const answer = (agentId: string, cardId: string, choiceId: string) => f.web().answerCard(f.chat(agentId), cardId, { idempotencyKey: newIdempotencyKey(), choiceId });
  const card = async (agentId: string, cardId: string) => (await cards(agentId)).find(item => item.cardId === cardId)!;
  return { id, computer, said, own, copy, answer, card, record: () => f.store(store => store.entries<any>("partner_cards").map(entry => entry.value)) };
}

it("asks the owner where the message came from when the computer's kernel wants approval, and passes the answer on", async () => {
  const f = await fixture();
  const { id, said, own, copy, answer, card, record } = await askedForApproval(f);
  // The partner's own card says whose message started the turn; its copy names the partner and shows the same request and choices.
  const pending = (await f.service.runtime(id)).extension!.sessions!.lookup(said.sent.messageId)!.pendingCards!;
  expect(pending).toMatchObject([{ cardId: own.cardId, chatId: f.chat(id), kind: "approval", origin: { kind: "delegation", reference: said.sent.messageId, sender: { kind: "agent", id: f.agent.id, name: "helper" } } }]);
  expect(own.text).toContain("rm -rf build");
  expect(own.text.split("\n")[0]).toContain("helper");
  expect(copy).toMatchObject({ status: "pending", source: "product", choices: own.choices.map(({ label }: any, index: number) => ({ choiceId: String(index), label })),
    display: { partnerApproval: { partner: { id, name: "laptop-agent" }, from: { id: f.agent.id, name: "helper" }, messageId: said.sent.messageId } } });
  expect(own.choices.map((c: any) => c.label)).toEqual(["同意", "拒绝", "本次会话允许", "取消"]);
  expect(copy.display!.partnerApproval).not.toHaveProperty("connection");
  expect(copy.text.endsWith(`处理「helper」转来的消息时需要执行：${own.text.split("\n").slice(1).join("\n")}`)).toBe(true);
  // The sender is told at once that its message waits for the owner, not left waiting or told it failed.
  expect(said.wait).toMatchObject({ results: [], pending: [{ messageId: said.sent.messageId, to: "laptop-agent", waitingFor: "owner_approval" }], ownerApprovalNote: OWNER_APPROVAL });
  expect(said.roster.waitingForReplies).toMatchObject([{ messageId: said.sent.messageId, state: "waiting for the owner's approval" }]);
  expect(said.roster.ownerApprovalNote).toBe(OWNER_APPROVAL);
  expect(said.roster.partners).toMatchObject([{ name: "laptop-agent", waiting: { messages: 1, approvals: 1 } }]);
  expect(record()).toMatchObject([{ status: "open", agentId: id, messageId: said.sent.messageId, cardId: own.cardId }]);
  // Somebody else's token or a line of text does not answer it: only the owner's choice on the card does.
  await expect(ledgerApi("bob", f.base + "/_agent-router/v1/web").answerCard(f.chat(f.agent.id), copy.cardId, { idempotencyKey: newIdempotencyKey(), choiceId: "0" })).rejects.toThrow();
  expect((await card(f.agent.id, copy.cardId)).status).toBe("pending");

  await answer(f.agent.id, copy.cardId, own.choices[0]!.choiceId);
  // The computer's turn goes on, and its reply returns to the conversation the message was sent from.
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(text => text.startsWith("Passing on")), "reply")).toContain("Removed build.");
  expect((await card(id, own.cardId)).status).not.toBe("pending");
  expect(record()).toMatchObject([{ status: "closed" }]);
  expect(await partnerView(f, id)).toMatchObject({ waiting: { messages: 0, approvals: 0 } });
}, 60_000);

it("passes a refusal on, and takes the copy away when the request ends or is answered in the partner's own conversation", async () => {
  // Refused where the message came from.
  let f = await fixture();
  let asked = await askedForApproval(f);
  await asked.answer(f.agent.id, asked.copy.cardId, asked.copy.choices.find((choice: any) => choice.label === "拒绝")!.choiceId);
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(text => text.startsWith("Passing on")), "reply")).toContain("Left build alone.");
  expect(asked.record()).toMatchObject([{ status: "closed" }]);
  for (const close of cleanup.splice(0).reverse()) await close();

  // Answered in the partner's own conversation: the copy is withdrawn, and an answer on it no longer counts.
  f = await fixture();
  asked = await askedForApproval(f);
  await asked.answer(asked.id, asked.own.cardId, asked.own.choices[0]!.choiceId);
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(text => text.startsWith("Passing on")), "reply")).toContain("Removed build.");
  await f.until(async () => (await asked.card(f.agent.id, asked.copy.cardId)).status !== "pending", "copy withdrawn");
  expect(asked.record()).toMatchObject([{ status: "closed" }]);
  for (const close of cleanup.splice(0).reverse()) await close();

  // The kernel stops waiting: its card expires, and so does the copy.
  f = await fixture();
  asked = await askedForApproval(f, 3000);
  await f.until(async () => (await asked.card(f.agent.id, asked.copy.cardId)).status !== "pending", "copy closed with the request");
  await f.until(() => asked.record()[0]?.status === "closed", "record closed");
  // Nothing was answered for the owner.
  expect(asked.computer.turns).toHaveLength(1);
  expect(await f.answers(asked.id)).toEqual([]);
}, 120_000);

it("passes acceptForSession (本次会话允许) through Router to Host and closes both cards approved", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  let decision: unknown;
  computer.respond(async turn => { decision = await turn.approve("ls -la"); return "Listed."; });
  let ready = false;
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return `Done: ${turn.delivered.results[0].answer}`;
    const sent = await turn.call("partners", { action: "message", to: "laptop-agent", intent: "relay", text: "List files." });
    await turn.call("partners", { action: "wait", messageIds: [sent.messageId], timeoutSeconds: 30 });
    ready = true;
    return "Waiting.";
  });
  await f.say(f.agent.id, "List files on laptop");
  await f.until(() => ready, "sender turn settled on owner approval");
  const cards = async (agentId: string) => (await f.events(agentId)).flatMap(event => event.kind === "card" ? [event.card] : []);
  const own = await f.until(async () => (await cards(id))[0], "partner card");
  const copy = await f.until(async () => (await cards(f.agent.id)).find(c => c.display?.partnerApproval), "copy card");
  expect(copy.choices.map((c: any) => c.label)).toEqual(["同意", "拒绝", "本次会话允许", "取消"]);
  await f.web().answerCard(f.chat(f.agent.id), copy.cardId, { idempotencyKey: newIdempotencyKey(), choiceId: copy.choices.find((choice: any) => choice.label === "本次会话允许")!.choiceId });
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(text => text.startsWith("Done:")), "session reply")).toContain("Listed.");
  expect(decision).toEqual({ decision: "acceptForSession" });
  expect((await cards(f.agent.id)).find(c => c.cardId === copy.cardId)?.status).toBe("approved");
  expect((await cards(id)).find(c => c.cardId === own.cardId)?.status).toBe("approved");
}, 60_000);

it("refuses a message to a partner with no paired computer and a recruit of a dismissed one", async () => {
  const f = await fixture();
  const { id } = await paired(f);
  // Dismissing ends the pairing; restoring leaves it waiting for a new one.
  expect((await f.api(`/agents/${id}/dismiss`, {})).data).toMatchObject({ connection: "pairing", device: null, host: null, dismissed: expect.any(String) });
  expect(f.mau.router.hostLinks.get(id)).toBeUndefined();
  const said: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    said.recruit = await turn.call("partners", { action: "recruit", name: "laptop-agent", duty: "Works on the owner's laptop" });
    return "Tried.";
  });
  await f.say(f.agent.id, "Bring the laptop back");
  await f.until(() => said.recruit, "recruit");
  expect(said.recruit).toMatchObject({ isError: true, error: "partner_not_recruitable" });
  expect((await f.api(`/agents/${id}`)).data.dismissed).toEqual(expect.any(String));

  expect((await f.api(`/agents/${id}/restore`, {})).data).toMatchObject({ connection: "pairing", dismissed: null });
  f.respond(async (turn: Turn) => {
    said.roster = await turn.call("partners", { action: "roster" });
    said.message = await turn.call("partners", { action: "message", to: "laptop-agent", intent: "ask", text: "Are you there?" });
    return "Tried again.";
  });
  await f.say(f.agent.id, "Ask the laptop");
  await f.until(() => said.message, "message");
  expect(said.roster.partners).toMatchObject([{ name: "laptop-agent", external: true, status: "unpaired" }]);
  expect(said.message).toMatchObject({ isError: true, error: "partner_unavailable", device: "unpaired" });
  expect(f.messages()).toEqual([]);
}, 60_000);

it("removes the pairing and every record with a deleted partner", async () => {
  const f = await fixture(), links = f.mau.router.hostLinks;
  const { id, computer } = await paired(f);
  computer.respond(() => "Done.");
  await f.say(id, "Hello");
  await f.until(async () => (await f.answers(id))[0], "answer");
  expect(links.get(id)).toBeDefined();
  expect((await call(f, "DELETE", `/agents/${id}`)).status).toBe(204);
  expect(links.get(id)).toBeUndefined();
  expect(await computer.connect()).toBe(false);
  expect((await f.api("/devices")).data).toEqual({ data: [] });
  expect((await f.api(`/agents/${id}`)).status).toBe(404);
  f.store(store => { expect(store.entries("external_partners")).toEqual([]); });
  // The name is free again, for a partner of any kind.
  const again = await f.api("/agents", { name: "laptop-agent", kind: "external" });
  expect(again.status).toBe(201);
  expect(again.data.agent.id).not.toBe(id);
  // A partner still waiting for its computer is deleted with its unused code.
  expect((await call(f, "DELETE", `/agents/${again.data.agent.id}`)).status).toBe(204);
  await expect(linkComputer(f.base, again.data.pairing.code, cleanup)).rejects.toThrow("host_link_code_invalid");
}, 60_000);

it("pins what a model is told about a partner on the owner's computer, and where a computer connects", () => {
  // Like the texts in `model-visible-text.test.ts`: every word steers a model, so a change is made on purpose.
  const message: PartnerMessage = { id: "pm-00000000000000000000000000000001", owner: "alice", intent: "relay", status: "sending", createdAt: "2026-01-02T03:04:05.000Z",
    from: { agentId: "a", name: "desk", duty: "Talks to the owner" }, to: { agentId: "b", name: "laptop-agent" }, text: "Which files changed today?",
    origin: { sessionId: "c", connectionId: "web", chain: 0, taskId: "t" }, sender: { feishu: true, connections: [], write: true }, grants: { feishu: true, connections: [], write: true } };
  expect(externalIncoming(message)).toEqual({
    about: "Your owner paired this computer so that the agents working for them can send you work. Your final answer goes back to the sender, which cannot see this computer: say what you did, what you found and what is still open.",
    sent: "2026-01-02T03:04:05.000Z", message: "Which files changed today?" });
  expect(externalIncoming(message, [{ ...message, id: "pm-00000000000000000000000000000002", intent: "inform", text: "The trip moved to June.", from: { agentId: "c", name: "trip" } }])).toMatchObject({
    about: expect.stringMatching(/ notes are what those agents left for you earlier; no reply to them is expected\.$/),
    notes: [{ from: "trip", sent: "2026-01-02T03:04:05.000Z", text: "The trip moved to June." }] });
  expect(EXTERNAL_PARTNERS).toBe("A partner listed with external: true is an agent the owner runs on their own computer, not in an environment like yours. " +
    "It works only while that computer is on: with status offline a relay or ask waits until the computer is back, so tell the owner; with status unpaired nothing can be sent. " +
    "An inform reaches it only together with the next relay or ask a partner sends it; when it has to know something now, send that as an ask or a relay. " +
    "It is connected by the owner: it cannot be recruited, and it does not message other partners.");
  expect(NEXT.offline).toBe("That computer is not connected now: the message waits until it is, for at most 48 hours. Tell the owner.");
  expect(PARTNERS_DESCRIPTION).toContain("- A partner on the owner's own computer has its own files and tools there and none of yours. Never give it a path in your environment; ask for what you need back in its answer.");
  expect(contextText({ you: "desk", notes: [], roster: [{ name: "laptop-agent", duty: null, external: true }, { name: "trip", duty: null }] }).partners)
    .toBe('The owner\'s other partners (you are "desk"):\n- laptop-agent, on the owner\'s own computer: no duty recorded\n- trip: no duty recorded');
  expect(OWNER_APPROVAL).toBe("A message that waits for the owner's approval has not failed and is not stuck: the partner handling it asked the owner before going on, " +
    "and the owner was shown the request, in this conversation when it could be shown here. It continues when the owner answers. " +
    "Tell the owner in one line that it waits for their answer, and end this turn; do not send the message again and do not approve anything yourself.");
  // The deploy step and doctor name Router's two paths without importing Router; they are the same.
  expect(HOST_LINK_PATHS).toEqual({ enroll: HOST_LINK_ENROLL_PATH, socket: HOST_LINK_SOCKET_PATH });
});
