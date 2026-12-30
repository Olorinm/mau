import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { newIdempotencyKey } from "../../../web/src/api/ledger.js";
import { partnersFixture, type PartnersFixture } from "../../fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const image = (f: PartnersFixture, name = "card.png") =>
  f.web().uploadAttachment(new Blob([readFileSync("web/public/icon-192.png")], { type: "image/png" }), name);
async function send(f: PartnersFixture, text: string, attachmentId: string) {
  await f.web().openDm(f.agent.id);
  return f.web().send(f.chat(f.agent.id), { idempotencyKey: newIdempotencyKey(), text, attachments: [attachmentId] });
}

it("shares a live forwarded image only through its accepted turn, merging aliases and duplicate attachments", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true }), end = f.hold(), id = f.agent.id;
  await f.say(id, "Describe this image.");
  const main = await f.turnOf(id);
  await main.call("partners", { recruit: { name: "Reader", duty: "Read images" } });
  const { session } = await main.call("threads", { open: { title: "Image" } });
  end(main);
  const job = await f.turnOf(id, 1);
  const file = await image(f);
  await send(f, "Give the color and shape.", file.attachmentId);
  const correction = await f.turnOf(id, 2);
  const delegate = (message: object) => job.call("partners", { message: { to: "Reader", ...message } });
  const attachments = [{ attachmentId: file.attachmentId }];
  expect(await delegate({ attachments })).toMatchObject({ isError: true });
  expect(await correction.call("threads", { steer: session })).toMatchObject({ status: "steered" });
  expect(await delegate({ note: "a", text: "b" })).toMatchObject({ error: "partners_invalid_input" });
  expect(await delegate({ note: "Read only.", text: "Read only.", attachments })).toMatchObject({ status: "sent", title: "Describe this image." });
  const work = await f.turnOf(f.partner("Reader").id);
  expect(f.record(f.messages()[0]!.id)).toMatchObject({ legacyText: true, text: "Read only." });
  expect(work.text).not.toContain("legacyText");
  expect(work.delivered).toMatchObject({ ownerAsked: "Describe this image.", supplements: ["Give the color and shape."], note: "Read only." });
  expect(work.body.workspaceAttachments).toMatchObject([{ name: "card.png" }]);
  expect(work.text).not.toContain("From the main conversation");
  expect(work.text.indexOf("ownerAsked")).toBeLessThan(work.text.indexOf("note"));
  const update = (await f.thread(id, session)).find(e => e.kind === "message" && e.text === "Give the color and shape.")!;
  await f.web().redact("obs:" + id + ":" + session, update.eventId, newIdempotencyKey());
  expect(await delegate({ attachments })).toMatchObject({ isError: true });
  expect(await delegate({})).toMatchObject({ status: "sent" });
  const plain = await f.turnOf(work.agentId, 1);
  expect(plain.delivered).not.toHaveProperty("supplements");
  expect(plain.body.workspaceAttachments).toBeUndefined();
  end(plain); end(work); end(job); end(correction);
}, 60000);

it("queues the raw command, then formats its delivery once, keeping the question and image available to the next hop", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true }), end = f.hold(), id = f.agent.id;
  await f.say(id, "Open a task.");
  const source = await f.turnOf(id);
  await source.call("partners", { recruit: { name: "Reader", duty: "Read images" } });
  const { session } = await source.call("threads", { open: { title: "Logo" } });
  end(source);
  const job = await f.turnOf(id, 1);
  const raw = "/discuss What shape is it?";
  await send(f, raw, (await image(f)).attachmentId);
  const update = await f.turnOf(id, 2);
  f.native.steerError = "turn_not_running";
  expect(await update.call("threads", { steer: session })).toMatchObject({ status: "queued" });
  await f.restart();
  end(job); end(update);
  const next = await f.turnOf(id, 3);
  expect(next.text).toBe('Start a discussion using the discuss operation of partners.\n\nFrom the main conversation, the owner said: "What shape is it?"');
  expect((await f.thread(id, session)).filter(e => e.kind === "message" && e.text === raw)).toHaveLength(1);
  expect(await next.call("partners", { message: { to: "Reader" } })).toMatchObject({ status: "sent" });
  const work = await f.turnOf(f.partner("Reader").id);
  expect(work.delivered).toMatchObject({ ownerAsked: "What shape is it?" });
  expect(work.body.workspaceAttachments).toMatchObject([{ name: "card.png" }]);
  end(next, "Handled the command."); end(work);
  await f.until(async () => {
    await f.mau.completedTurns.tick();
    return f.mau.partners["port"].rounds?.("@alice:example.test", id, session, 5)
      .find(row => row.answered === "Handled the command.");
  }, "indexed command").then(row => expect(row.asked).toBe(raw));
}, 60000);

it("reserves each picture once per internal peer before a handoff without giving out the host's updates or history", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true }), end = f.hold(), id = f.agent.id;
  const file = await image(f);
  await send(f, "Review this logo.", file.attachmentId);
  const main = await f.turnOf(id);
  const participants = ["Blue", "Green"];
  for (const name of participants) await main.call("partners", { recruit: { name, duty: "Review images" } });
  const admission = await f.admission(main);
  await f.web().steer(f.chat(id), admission.reference, "Private to the host.");
  const call = () => main.call("partners", { discuss: { participants, attachments: [{ attachmentId: file.attachmentId }] } });
  const reserved = await call();
  expect(reserved).toMatchObject({ status: "reserved" });
  expect(await call()).toEqual(reserved);
  expect(f.messages()).toHaveLength(0);
  end(main);
  for (const name of participants) {
    const peer = await f.turnOf(f.partner(name).id);
    expect(peer.body.workspaceAttachments).toMatchObject([{ name: "card.png" }]);
    expect(peer.delivered!.message).toContain("Review this logo.");
    expect(peer.text).not.toMatch(/Private to the host|sourceSession|supplements/);
    end(peer);
  }
}, 60000);

it("releases unused discussion copies after a repeated reservation and cancellation", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true }), end = f.hold(), id = f.agent.id;
  await send(f, "Check this attachment.", (await image(f)).attachmentId);
  const main = await f.turnOf(id), participants = ["Blue", "Green"];
  for (const name of participants) await main.call("partners", { recruit: { name, duty: "Review images" } });
  const target = (await f.service.runtime(f.partner("Blue").id)).extension!.sessions!;
  const staged = vi.spyOn(target, "preflightDelegation");
  const call = () => main.call("partners", { discuss: { participants } });
  expect(await call()).toMatchObject({ status: "reserved" });
  expect(await call()).toMatchObject({ status: "reserved" });
  expect(staged).toHaveBeenCalledTimes(2);
  const [keep, discard] = staged.mock.calls;
  expect(await target.preflightDelegation(...keep!)).toHaveLength(1);
  await expect(target.preflightDelegation(...discard!)).rejects.toThrow();
  await f.mau.partners.finishThread(await f.admission(main), false);
  await expect(target.preflightDelegation(...keep!)).rejects.toThrow();
  expect(f.messages()).toHaveLength(0);
  end(main);
}, 60000);

it("takes late accepted images into a new thread and falls back to a file title for a file-only task", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true }), end = f.hold(), id = f.agent.id;
  await send(f, "", (await image(f)).attachmentId);
  const main = await f.turnOf(id), admission = await f.admission(main);
  await main.call("partners", { recruit: { name: "Reader", duty: "Read images" } });
  expect(await main.call("partners", { message: { to: "Reader" } })).toMatchObject({ status: "sent", title: "card.png" });
  const reader = await f.turnOf(f.partner("Reader").id);
  expect(await main.call("threads", { open: { title: "Files" } })).toMatchObject({ status: "opened" });
  const second = await image(f, "other.png");
  expect(await f.web().steer(f.chat(id), admission.reference, "Also check this one.", newIdempotencyKey(), [second.attachmentId]))
    .toMatchObject({ event: { steerStatus: "accepted" } });
  end(main);
  const job = await f.turnOf(id, 1);
  expect(job.body.workspaceAttachments).toMatchObject([{ name: "card.png" }, { name: "other.png" }]);
  expect(job.text).toContain("Also check this one.");
  expect(await job.call("partners", { message: { to: "Reader" } })).toMatchObject({ status: "sent" });
  const peer = await f.turnOf(reader.agentId, 1);
  expect(peer.body.workspaceAttachments).toMatchObject([{ name: "card.png" }, { name: "other.png" }]);
  expect(peer.delivered?.supplements).toEqual(["Also check this one."]);
  end(reader); end(job); end(peer);
}, 60000);
