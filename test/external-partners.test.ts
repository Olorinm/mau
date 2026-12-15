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
    for (const collection of ["employee_completed_turns", "employee_session_aliases", "business_session_memory", "business_session_instructions", "business_session_catalog", "business_turn_inputs", "business_runs", "partner_activity"])
      expect(store.entries<unknown>(collection).filter(entry => entry.id.includes(id) || JSON.stringify(entry.value).includes(id)), collection).toEqual([]);
  });
  // The fixture's own partner still gets everything.
  f.respond(() => "Hello.");
  await f.say(f.agent.id, "Hi");
  const own = await f.turnOf(f.agent.id);
  expect(own.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["channel", "partners", "threads", "memory", "session_search", "proactive_work"]);
  expect(own.body.instructions).toContain("Work carefully.");
}, 60_000);

it("keeps a message for a computer that is off until it is back, and says offline meanwhile", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  computer.disconnect();
  await f.until(async () => (await f.api(`/agents/${id}`)).data.connection === "offline", "offline");
  await f.say(id, "Are you there?");
  f.respond(async (turn: Turn) => JSON.stringify(await turn.call("partners", { message: { to: "laptop-agent", text: "Which files changed today?" } })));
  await f.say(f.agent.id, "Ask the laptop");
  const receipt = JSON.parse(await f.until(async () => (await f.answers(f.agent.id))[0], "receipt"));
  expect(receipt).toMatchObject({ status: "sent", to: "laptop-agent", expectsReply: true, next: NEXT.offline });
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

it("lets the main partner message a partner on the owner's computer, and brings its reply back", async () => {
  const f = await fixture();
  const { id, computer } = await paired(f);
  computer.respond(turn => turn.body.input.includes("budget") ? "The budget file says 20000." : "Noted.");
  const said: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return `Passing on: ${turn.delivered.results[0].answer}`;
    said.roster = await turn.call("partners", { roster: {} });
    said.relay = await turn.call("partners", { message: { to: "laptop-agent", text: "The owner asks: what is the budget?" } });
    said.recruit = await turn.call("partners", { recruit: { name: "laptop-agent", duty: "Works on the owner's laptop" } });
    return "Asked the laptop.";
  });
  await f.say(f.agent.id, "What is my budget?");
  await f.until(() => said.recruit, "calls");
  // The conversation was shown that this partner is on the owner's own computer, along with the dynamic external note.
  expect((await f.turnOf(f.agent.id)).told.partners).toBe('Other partners:\n- laptop-agent, on the owner\'s own computer: "Works on the owner\'s laptop"\nRemote partners cannot see local files or history.');
  // The roster marks it and says what its statuses mean.
  expect(said.roster.partners).toMatchObject([{ name: "laptop-agent", external: true, status: "idle", kernel: "claude", model: "default", effort: "default", duty: "Works on the owner's laptop" }]);
  expect(said.roster.externalNote).toBe(EXTERNAL_PARTNERS);
  expect(said.relay).toMatchObject({ status: "sent", expectsReply: true }); expect(said.relay).not.toHaveProperty("next");
  expect(said.recruit).toMatchObject({ isError: true, error: "partner_name_taken" });

  // The computer gets the message with who sent it and where the answer goes.
  const turn = await f.until(() => computer.turns[0], "turn at the computer");
  const message = f.record(said.relay.messageId), input = turn.body.input as string;
  expect(JSON.parse(input)).toEqual({ from: { partner: "helper" }, ...externalIncoming(message) });
  expect(JSON.parse(input)).toMatchObject({ message: "The owner asks: what is the budget?" });
  expect(computer.refused).toEqual([]);
  expect(message).toMatchObject({ sentTo: { kernel: "claude", model: null, effort: null }, grants: { connections: [] } });
  // The reply returns to the conversation the message was sent from, as a turn of the sender.
  expect(await f.until(async () => (await f.answers(f.agent.id)).find(answer => answer.startsWith("Passing on")), "reply")).toContain("The budget file says 20000.");
  const returned = await f.until(() => f.messages().find(item => item.id === said.relay.messageId && item.status === "returned"), "handover recorded");
  expect(returned).toMatchObject({ status: "returned", result: { status: "completed", answer: "The budget file says 20000." } });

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
  await f.say(id, "What do you know?");
  const owners = await f.until(() => computer.turns[1], "the owner's turn");
  expect(owners.body.input.split("\n")[0]).toBe("What do you know?");
  await f.until(async () => (await f.answers(id)).length === 2, "the owner's turn ended");
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return "Passed on again.";
    said.ask = await turn.call("partners", { message: { to: "Mac", text: "Which hotel?" } });
    return "Asked.";
  });
  await f.say(f.agent.id, "Ask the laptop which hotel");
  const carried = await f.until(() => computer.turns[2], "second partner turn");
  expect(JSON.parse(carried.body.input)).toEqual({ from: { partner: "helper" }, ...externalIncoming(f.record(said.ask.messageId)) });
}, 60_000);

/** helper asks the laptop to do something its kernel asks the owner about; the helper sends asynchronously and the owner sees the approval card. */
async function askedForApproval(f: PartnersFixture, deadlineMs?: number) {
  const { id, computer } = await paired(f);
  computer.respond(async turn => (await turn.approve("rm -rf build", deadlineMs)).decision === "accept" ? "Removed build." : "Left build alone.");
  const said: Record<string, any> = {};
  f.respond(async (turn: Turn) => {
    if (turn.delivered?.results) return `Passing on: ${turn.delivered.results[0].answer}`;
    said.sent = await turn.call("partners", { message: { to: "laptop-agent", text: "Remove the build directory." } });
    return "Asked laptop.";
  });
  await f.say(f.agent.id, "Clean the laptop's build");
  const cards = async (agentId: string) => (await f.events(agentId)).flatMap(event => event.kind === "card" ? [event.card] : []);
  const own = (await f.until(async () => (await cards(id))[0], "the laptop's own card"));
  const copy = await f.until(async () => (await cards(f.agent.id)).find(card => card.display?.partnerApproval), "the card where the message came from");
  const firstTurn = await f.turnOf(f.agent.id);
  said.roster = await f.mau.partners.execute(await f.admission(firstTurn), { roster: {} }, "roster-while-approval");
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
  // The roster shows that the message waits for the owner's approval.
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
    await turn.call("partners", { message: { to: "laptop-agent", text: "List files." } });
    ready = true;
    return "Asked laptop.";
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
    said.recruit = await turn.call("partners", { recruit: { name: "laptop-agent", duty: "Works on the owner's laptop" } });
    return "Tried.";
  });
  await f.say(f.agent.id, "Bring the laptop back");
  await f.until(() => said.recruit, "recruit");
  expect(said.recruit).toMatchObject({ isError: true, error: "partner_not_recruitable" });
  expect((await f.api(`/agents/${id}`)).data.dismissed).toEqual(expect.any(String));

  expect((await f.api(`/agents/${id}/restore`, {})).data).toMatchObject({ connection: "pairing", dismissed: null });
  f.respond(async (turn: Turn) => {
    said.roster = await turn.call("partners", { roster: {} });
    said.message = await turn.call("partners", { message: { to: "laptop-agent", text: "Are you there?" } });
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
  expect(EXTERNAL_PARTNERS).toBe("A partner listed with external: true is an agent on the owner's own computer, not in your environment. " +
    "It cannot access your local files or history. Only reference files it can access. " +
    "With status offline a message waits until that computer reconnects (tell the owner); with status unpaired nothing can be sent. " +
    "It is connected by the owner, cannot be recruited, and does not message other partners.");
  expect(NEXT.offline).toBe("That computer is not connected now: the message waits until it is, for at most 48 hours. Tell the owner.");
  expect(PARTNERS_DESCRIPTION).not.toContain("owner's own computer");
  expect(contextText({ roster: [{ name: "laptop-agent", duty: null, external: true }, { name: "trip", duty: null }] }).partners)
    .toBe('Other partners:\n- laptop-agent, on the owner\'s own computer: no duty recorded\n- trip: no duty recorded\nRemote partners cannot see local files or history.');
  expect(OWNER_APPROVAL).toBe("A message that waits for the owner's approval has not failed and is not stuck: the partner handling it asked the owner before going on, " +
    "and the owner was shown the request, in this conversation when it could be shown here. It continues when the owner answers. " +
    "Tell the owner in one line that it waits for their answer, and end this turn; do not send the message again and do not approve anything yourself.");
  // The deploy step and doctor name Router's two paths without importing Router; they are the same.
  expect(HOST_LINK_PATHS).toEqual({ enroll: HOST_LINK_ENROLL_PATH, socket: HOST_LINK_SOCKET_PATH });
});

it("forwards only the user turn that opened a fork to a linked partner, then asks for text on a return turn", async () => {
  const f = await fixture(), end = f.hold(), id = f.agent.id;
  const created = await f.api("/agents", { name: "reviewer", kind: "external" });
  const remote = created.data.agent.id;
  const computer = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true });
  await f.until(async () => (await f.api("/agents/" + remote)).data.partnerSessions, "session support");
  computer.respond(() => "Reviewed.");
  const original = "按第二个版本。\n保留标题。";
  await f.say(id, original);
  const source = await f.turnOf(id);
  const { session } = await source.call("threads", { open: { title: "Review", progress: "Private checkpoint" } });
  end(source, "Moved.");
  const job = await f.turnOf(id, 1);
  expect(job.text).toContain("Private checkpoint");
  const send = { message: { to: "reviewer", forwardOwner: true } };
  // The note fits the text field, but escaping it would put the forwarded JSON over Router's limit.
  expect(await job.call("partners", { message: { ...send.message, text: '"'.repeat(13_000) } })).toMatchObject({ error: "partner_message_too_large" });
  expect(computer.turns).toHaveLength(0);
  expect(await job.call("partners", { message: { to: "reviewer" } })).toMatchObject({ error: "partner_message_empty" });
  const sent = await job.call("partners", send);
  expect(sent).toMatchObject({ status: "sent" });
  const first = await f.until(() => computer.turns[0], "forwarded request");
  expect(JSON.parse(first.body.input).message).toBe(original);
  expect(first.body.input).not.toContain("Private checkpoint");
  expect((await f.thread(id, session)).find(e => e.kind === "message")?.display?.threadOpening?.asked).toBe(original);
  end(job, "Waiting for review.");
  const back = await f.turnOf(id, 2);
  expect(await back.call("partners", send)).toMatchObject({ error: "partner_message_empty", instruction: expect.stringContaining("text") });
  expect(computer.turns).toHaveLength(1);
  await back.call("partners", { message: { ...send.message, session: sent.session, text: "Review the final draft." } });
  const follow = await f.until(() => computer.turns[1], "follow-up");
  expect(JSON.parse(follow.body.input).message).toBe("Review the final draft.");
  end(back, "Follow-up sent.");
}, 60_000);

it("uses Mau threads, history and rotation only for an opted-in link, with independent concurrent turns", async () => {
  const f = await fixture(), end = f.hold();
  const created = await f.api("/agents", { name: "remote", kind: "external" });
  const id = created.data.agent.id;
  const computer = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true, tokens: 210_000 });
  await f.until(async () => (await f.api("/agents/" + id)).data.partnerSessions, "runtime discovery");
  await f.say(f.agent.id, "Do not pass my raw prompt to the terminal");
  end(await f.turnOf(f.agent.id), "Understood.");
  await f.until(async () => (await f.answers(f.agent.id)).length === 1, "private turn finished");
  await f.say(f.agent.id, "layout");
  const leader = await f.turnOf(f.agent.id, 1), admission = await f.admission(leader);
  let n = 0;
  const send = (text: string | undefined, into: object) => f.mau.partners.execute(admission,
    { message: { to: "remote", text, ...into } }, "send-" + ++n) as Promise<any>;
  let release!: (answer: string) => void;
  const waiting = new Promise<string>(resolve => { release = resolve; });
  computer.respond(turn => JSON.parse(turn.body.input).message === "layout" ? waiting : "done");
  expect(await send(undefined, { title: "Design" })).toMatchObject({ error: "partner_message_empty" });
  const a = await send(undefined, { title: "Design", forwardOwner: true });
  const first = await f.until(() => computer.turns[0], "first session running");
  expect(JSON.parse(first.body.input).message).toBe("layout");
  expect(first.body.input).not.toMatch(/raw prompt|sourceSession|ownerAsked/);
  const b = await send("chart", {});
  const second = await f.until(() => computer.turns[1], "second starts before first returns", 280);
  expect(JSON.parse(second.body.input).message).toBe("chart");
  expect(a.session).toMatch(/^ps-/);
  expect(b.session).not.toBe(a.session);
  expect(second.body.sessionId).not.toBe(first.body.sessionId);
  release("red");
  async function used(turns: number) {
    return f.until(async () => {
      await f.mau.completedTurns.tick();
      const use = f.mau.partners.sessions.use(id, a.session);
      return use && use.turns >= turns ? use : undefined;
    }, "indexed usage", 240);
  }
  expect((await used(1)).tokens).toBe(210_000);
  const listed = await leader.call("session_search", { action: "list", partner: "remote" });
  expect(listed.sessions).toHaveLength(2);
  const read = await leader.call("session_search", { action: "read", partner: "remote", sessionId: a.session });
  expect(JSON.stringify(read)).toContain("layout");
  expect(JSON.stringify(read)).toContain("red");
  expect(JSON.stringify(read)).not.toContain("raw prompt");
  const more = await send("layout", { session: a.session });
  expect(more.session).toBe(a.session);
  expect((await f.until(() => computer.turns[2], "continue")).body.sessionId).toBe(first.body.sessionId);
  expect(JSON.parse(computer.turns[2]!.body.input).message).toBe("layout");
  await used(2);
  expect((await f.api("/agents/" + id + "/sessions")).data.data).toHaveLength(2);
  const roster = await f.mau.partners.execute(admission, { roster: {} }, "roster") as any;
  const remote = roster.partners.find((p: { name: string }) => p.name === "remote");
  expect(remote.recentSessions).toHaveLength(2);
  expect(remote.partnerSessions).toBe(true);
  expect(remote).not.toHaveProperty("messageNote");
  await f.mau.partners.retire(Date.now() + 13 * 3600000);
  await send("after rotation", { session: a.session });
  const rotated = await f.until(() => computer.turns[3], "new execution window");
  expect(rotated.body.sessionId).not.toBe(first.body.sessionId);
  expect(rotated.body.sessionId).not.toBe(second.body.sessionId);
  expect((await f.thread(id, a.session)).some(e => e.kind === "window")).toBe(true);
  expect((await f.api("/agents/" + id + "/memory")).status).toBe(409);
  computer.respond(() => "owner answer");
  const path = "/agents/" + id + "/sessions";
  const own = await f.api(path, { text: "Direct topic", key: "thread-one" });
  expect(own.status).toBe(202);
  const ownerTurn = await f.until(() => computer.turns[4], "open topic");
  expect(ownerTurn.body.input).toBe("Direct topic");
  expect(ownerTurn.body.sessionId).not.toBe(rotated.body.sessionId);
  expect((await f.api(path + "/" + own.data.id + "/messages", { text: "Follow up", key: "reply-one" })).status).toBe(202);
  const follow = await f.until(() => computer.turns[5], "continue topic");
  expect(follow.body.sessionId).toBe(ownerTurn.body.sessionId);
  expect(follow.body.input).toBe("Follow up");
  end(leader, "Done");
}, 25000);

it("continues a linked direct conversation, resets its native window on new chat and preserves history", async () => {
  const f = await fixture(), created = await f.api("/agents", { name: "remote", kind: "external" });
  const id = created.data.agent.id, path = "/agents/" + id;
  const computer = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true, tokens: 210_000 });
  await f.until(async () => (await f.api(path)).data.partnerSessions, "session support");
  const work = (await f.service.runtime(id)).extension!.sessions!;
  const main = work.openOwnerConversation().sessionId;
  computer.respond(turn => "ok-" + turn.body.input);
  const ask = async (text: string) => {
    const index = computer.turns.length;
    await f.say(id, text);
    await f.until(async () => (await f.answers(id)).includes("ok-" + text), text);
    return computer.turns[index]!.body.sessionId;
  };
  const original = await ask("first");
  expect(await ask("second")).toBe(original);
  await f.until(async () => {
    await f.mau.completedTurns.tick();
    return f.mau.partners.sessions.use(id, main)?.turns === 2;
  }, "private usage", 180);
  expect(f.mau.partners.sessions.use(id, main)?.tokens).toBe(210_000);
  expect(work.resetOwnerConversation()).toBeTruthy();
  const fresh = await ask("third");
  expect(fresh).not.toBe(original);
  expect((await f.answers(id))).toEqual(["ok-first", "ok-second", "ok-third"]);
  expect((await f.api(path + "/sessions")).data.data).toHaveLength(0);
}, 24000);
