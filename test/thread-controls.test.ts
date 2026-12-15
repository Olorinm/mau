import { afterEach, expect, it, vi } from "vitest";
import { partnersFixture } from "./fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

it.each([true, false])("replays interrupted owner work once with authorized attachments=%s", async withFile => {
  const f = await partnersFixture(cleanup), base = "/agents/" + f.agent.id + "/sessions";
  f.respond(async () => { throw Object.assign(new Error("lost"), { outcomeUnknown: true }); });
  const file = withFile ? await f.web().uploadAttachment(new Blob(["hello"], { type: "text/plain" }), "retry.txt") : undefined;
  const { id } = (await f.api(base, { key: "first", text: "请读取", ...(file ? { attachments: [file.attachmentId] } : {}) })).data;
  const events = () => f.thread(f.agent.id, id);
  const card = await f.until(async () => (await events()).find(e => e.kind === "card"), "interrupted");
  expect(card.card.canRetry).toBe(true);
  f.respond(async () => "收到");
  const answer = () => f.api(base + "/" + id + "/cards/" + card.card.cardId + "/answer", { idempotencyKey: "retry".repeat(5), choiceId: "0" });
  expect((await answer()).status).toBe(200);
  expect((await answer()).data.status).toBe("duplicate");
  const original = await f.turnOf(f.agent.id), retry = await f.turnOf(f.agent.id, 1);
  expect(retry.text).toBe(original.text);
  expect(retry.body.attachments).toEqual(original.body.attachments);
  if (file) {
    const messages = (await events()).filter(e => e.kind === "message" && e.role === "user");
    expect(messages[1]?.attachments?.[0]?.attachmentId).not.toBe(file.attachmentId);
    expect(retry.body.attachments[0].name).toBe("retry.txt");
  }
  expect(f.turns).toHaveLength(2);
}, 45000);

it("rejects thread commands, conflicts on withdrawal key reuse and clears the preview", async () => {
  const f = await partnersFixture(cleanup), base = "/agents/" + f.agent.id + "/sessions";
  const end = f.hold();
  const { id, turnId } = (await f.api(base, { text: "开始", key: "first" })).data;
  const target = base + "/" + id, active = await f.turnOf(f.agent.id);
  for (const text of [" /NEW", "/clear ", "/thread hello"]) {
    expect((await f.api(base, { key: "bad", text })).status).toBe(422);
    expect((await f.api(target + "/messages", { key: "bad", text })).status).toBe(422);
    expect((await f.api(target + "/turns/" + turnId + "/steer", { idempotencyKey: "bad".repeat(6), text })).status).toBe(422);
  }
  const send = () => f.api(target + "/messages", { key: "queued", text: "稍后撤回" });
  const second = (await send()).data;
  expect(second.addressed).toEqual([{ agentId: f.agent.id, state: "queued" }]);
  const withdraw = (event: string) => f.api(target + "/events/" + event + "/redact", { idempotencyKey: "withdraw".repeat(2) });
  expect((await withdraw(second.event.eventId)).data.dropped).toBe(true);
  expect((await withdraw((await f.thread(f.agent.id, id))[0]!.eventId)).status).toBe(409);
  expect((await send()).data.event.redacted).toBe(true);
  expect(f.mau.partners.sessions.get(id)?.ownerLast).toBeUndefined();
  end(active);
  await f.until(async () => (await f.thread(f.agent.id, id)).some(e => e.kind === "turn" && e.state === "completed"), "complete");
  expect((await f.api(target + "/archive", { archived: true })).status).toBe(200);
  expect(f.turns).toHaveLength(1);
}, 45000);
