import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardConfig, readGuards, OutboundGuards } from "../../../src/outbound-guards.js";
import { newIdempotencyKey } from "../../../web/src/api/ledger.js";
import { partnersFixture } from "../../fixtures/partners.js";
import { linkComputer } from "../../fixtures/host-links.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const target = { agentId: "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda", external: true, owner: "test" };
const entry = (mode: string) => ({ match: { external: true }, timeoutMs: 5000, command: [process.execPath, "-e", `
  const {readFileSync} = require('fs'), {createHash} = require('crypto');
  const v = JSON.parse(readFileSync(0, "utf8")), mode = process.argv[1];
  if (mode === "timeout") setTimeout(() => {}, 5000);
  else if (mode === "size") console.log("x".repeat(9000));
  else if (mode === "exit") process.exit(1);
  else if (mode === "invalid") console.log("not json");
  else if (v.operation === "capabilities")
    console.log(JSON.stringify({version:1,policyVersion:"test",operations:[mode === "missing" ? "file.upload" : "agent.message"]}));
  else {
    if (process.env.HOME || v.version !== 1 || !v.target.external) process.exit(3);
    for (const f of v.payload.attachments || []) {
      if (f.data || createHash("sha256").update(readFileSync(f.path)).digest("hex") !== f.sha256) process.exit(4);
    }
    const blocked = mode === "block" || v.payload.input.includes("PRIVATE") ||
      (v.phase === "dispatch" && v.payload.input.includes("LATE"));
    console.log(JSON.stringify(blocked ? {version:1,decision:"block",code:"internal_url",reason:"PRIVATE"} :
      {version:1,decision:mode === "unknown" ? "require_approval" : "allow"}));
  }`, mode], rulesFile: "/rules.txt" });
const check = { phase: "dispatch", operation: "agent.message", source: "delegation",
  payload: { input: "ok", attachments: [{ name: "a", mediaType: "text/plain", data: "YQ==" }] } } as const;

it("ignores adapter settings only at the top level and enforces the configured guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-extension-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "outbound-guards.json");
  const rule = entry("block");
  const config = { adapterAgentId: target.agentId, outboundGuards: [rule] };
  expect(guardConfig.parse(config)).toEqual({ outboundGuards: [rule] });
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  await expect(readGuards(dir).factory(target)!(check)).rejects.toThrow("policy_block");
  for (const invalid of [
    { adapterAgentId: target.agentId },
    { ...config, outboundGuards: [{ ...rule, bypass: true }] },
    { ...config, outboundGuards: [{ ...rule, match: { external: true, extra: true } }] },
    { ...config, outboundGuards: [{ ...rule, match: { agentId: target.agentId, extra: true } }] },
    { ...config, outboundGuards: Array(9).fill(rule) },
  ]) {
    writeFileSync(file, JSON.stringify(invalid));
    expect(() => readGuards(dir)).toThrow("invalid_outbound_guards_config");
  }
});

it("applies every matching rule in order and never permits incomplete checks", async () => {
  const rules = (...modes: string[]) => new OutboundGuards(guardConfig.parse({ outboundGuards: modes.map(entry) }).outboundGuards);
  expect(rules("allow").factory({ ...target, external: false })).toBeUndefined();
  const exact = guardConfig.parse({ outboundGuards: [{ ...entry("allow"), match: { agentId: target.agentId } }] });
  expect(() => new OutboundGuards(exact.outboundGuards).factory({ ...target, external: false })).toThrow("guard_requires_linked_host");
  expect(await rules("allow").factory(target)!(check)).toBe("allow");
  await expect(rules("allow", "block").factory(target)!(check)).rejects.toThrow("policy_block");
  for (const mode of ["exit", "unknown", "missing", "invalid", "size"])
    await expect(rules(mode).factory(target)!(check)).rejects.toThrow("guard_unavailable");
  const timed = new OutboundGuards(guardConfig.parse({ outboundGuards: [{ ...entry("timeout"), timeoutMs: 100 }] }).outboundGuards);
  await expect(timed.factory(target)!(check)).rejects.toThrow("guard_unavailable");
  const dir = mkdtempSync(join(tmpdir(), "guard-config-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  expect(readGuards(dir).enabled).toBe(false);
  const file = join(dir, "outbound-guards.json");
  writeFileSync(file, JSON.stringify(exact), { mode: 0o600 });
  expect(readGuards(dir).enabled).toBe(true);
  chmodSync(file, 0o644); // Override a restrictive test-runner umask.
  expect(() => readGuards(dir)).toThrow("invalid_outbound_guards_config");
}, 20000);

it("preflights before reservation, limits retries, and rechecks at the linked Host", async () => {
  const f = await partnersFixture(cleanup, { guardConfig: { outboundGuards: [entry("allow")] } });
  const create = async (name: string) => {
    const created = await f.api("/agents", { name, kind: "external" });
    const computer = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true });
    await f.until(async () => (await f.api("/agents/" + created.data.agent.id)).data.partnerSessions, "paired");
    computer.respond(() => "OK");
    return computer;
  };
  const a = await create("East"), b = await create("West");
  const end = f.hold();
  await f.say(f.agent.id, "PRIVATE");
  const turn = await f.turnOf(f.agent.id);
  expect(turn.told.partners).toContain("[outbound guard: read /rules.txt before sending]");
  const call = (text: string) => turn.call("partners", { message: { to: "East", text } });
  const refusal = await call("PRIVATE");
  expect(refusal).toMatchObject({ code: "policy_block", rulesFile: ["/rules.txt"] });
  expect(JSON.stringify(refusal)).not.toContain("PRIVATE");
  expect(await turn.call("partners", { discuss: { participants: ["East", "West"] } })).toMatchObject({ error: "policy_block" });
  expect(f.messages()).toHaveLength(0);
  expect((await call("PRIVATE")).error).toBe("outbound_limit");
  expect((await call("ok")).error).toBe("outbound_limit");
  expect(a.turns).toHaveLength(0);
  const late = await turn.call("partners", { message: { to: "West", text: "LATE" } });
  expect(late.status).toBe("sent");
  await f.until(() => f.record(late.messageId)?.result?.error === "policy_block", "late block");
  expect(b.turns).toHaveLength(0);
  const ok = await turn.call("partners", { message: { to: "West", text: "sanitized" } });
  expect(ok.status).toBe("sent");
  const received = await f.until(() => b.turns[0], "clean message");
  expect(JSON.parse(received.body.input).message).toBe("sanitized");
  expect(received.body.input).not.toContain("PRIVATE");
  end(turn, "done");
}, 60000);

it("keeps uploads out of linked messages and every copy of a mixed discussion", async () => {
  const f = await partnersFixture(cleanup, { streamFiles: true, guardConfig: { outboundGuards: [entry("allow")] } });
  const created = await f.api("/agents", { name: "Remote", kind: "external" });
  const remote = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true });
  await f.until(async () => (await f.api("/agents/" + created.data.agent.id)).data.partnerSessions, "paired");
  remote.respond(() => "OK");
  const end = f.hold(), id = f.agent.id;
  await f.web().openDm(id);
  const file = await f.web().uploadAttachment(new Blob(["PRIVATE"], { type: "text/plain" }), "local.txt");
  await f.web().send(f.chat(id), { text: "Review plan A.", attachments: [file.attachmentId], idempotencyKey: newIdempotencyKey() });
  const main = await f.turnOf(id);
  await main.call("partners", { recruit: { name: "Local", duty: "Review proposals" } });
  expect(await main.call("partners", { message: { to: "Remote", note: "Review plan B." } })).toMatchObject({ status: "sent" });
  expect(await main.call("partners", { discuss: { participants: ["Local", "Remote"] } })).toMatchObject({ status: "reserved" });
  end(main);
  const local = await f.turnOf(f.partner("Local").id);
  const sent = await f.until(() => remote.turns.length === 2 && remote.turns, "both requests");
  expect(JSON.parse(sent[0]!.body.input).message).toBe("Review plan B.");
  expect(JSON.parse(sent[1]!.body.input).message).toContain("Review plan A.");
  expect(local.delivered?.message).toContain("Review plan A.");
  for (const request of [local, ...sent]) {
    expect(request.body.workspaceAttachments).toBeUndefined();
    expect(JSON.stringify(request.body)).not.toMatch(/local\.txt|PRIVATE/);
  }
  expect(f.messages().every(m => !f.record(m.id).delegatedAttachments)).toBe(true);
  end(local);
}, 60000);

it("rechecks external policy before fork after the original discussion intent was allowed", async () => {
  const f = await partnersFixture(cleanup, { guardConfig: { outboundGuards: [entry("allow")] } });
  const participants = ["East", "West"];
  for (const name of participants) {
    const created = await f.api("/agents", { name, kind: "external" });
    await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true });
    await f.until(async () => (await f.api("/agents/" + created.data.agent.id)).data.partnerSessions, "paired");
  }
  const end = f.hold();
  await f.say(f.agent.id, "Review this design");
  const source = await f.turnOf(f.agent.id);
  const receipt = await source.call("partners", { discuss: { participants } });
  expect(receipt.status).toBe("reserved");
  const blocked = new OutboundGuards(guardConfig.parse({ outboundGuards: [entry("block")] }).outboundGuards);
  vi.spyOn(f.mau.partners["port"].guards!, "factory").mockImplementation(blocked.factory);
  end(source);
  await f.until(async () => (await f.events(f.agent.id)).some(e => e.kind === "notice" && e.text.includes("未能确认交接")), "blocked transfer");
  expect(f.forks).toHaveLength(0);
  expect(f.messages()).toHaveLength(0);
  expect(f.mau.partners.sessions.get(receipt.session)).toBeUndefined();
}, 45_000);

const peer = { ...target, id: "link" };
function filePolicy(policy: unknown, mode?: string) {
  const config = guardConfig.parse({ outboundGuards: mode ? [entry(mode)] : [], partnerFiles: { [peer.agentId]: policy } });
  return new OutboundGuards(config.outboundGuards, config.partnerFiles);
}

it("defaults closed, restricts the selected peer to incoming files and hides capabilities offline", async () => {
  const closed = new OutboundGuards([]).linkFilePolicy(peer);
  const input = { phase: "dispatch", direction: "receive", files: [] } as const;
  expect(closed).toMatchObject({ send: false, receive: false });
  await expect(closed.check(input)).rejects.toMatchObject({ rule: "file_receive_disabled" });
  await expect(closed.check({ ...input, direction: "send" })).rejects.toMatchObject({ rule: "file_send_disabled" });
  const receive = filePolicy({ receive: true });
  expect(receive.files(peer.agentId, true)).toMatchObject({ send: false, receive: true, text: false, scanText: false,
    maxFileBytes: 256 * 1024 ** 2, maxMessageBytes: 512 * 1024 ** 2, maxFiles: 16 });
  expect(receive.files(peer.agentId, false).receive).toBe(false);
  expect(receive.files("another", true).receive).toBe(false);
  const policy = receive.linkFilePolicy(peer);
  expect(policy.revision).not.toBe(closed.revision);
  expect(await policy.check(input)).toBe("allow");
  await expect(policy.check({ ...input, direction: "send" })).rejects.toMatchObject({ rule: "file_send_disabled" });
  expect(() => filePolicy({ send: true, binary: [{ mime: "video/mp4", extension: ".txt" }] })).toThrow();
  expect(() => filePolicy({ send: "allow" })).toThrow();
  expect(filePolicy({}, "allow").files(peer.agentId, true)).toMatchObject({ send: false, receive: false });
  const disabled = filePolicy({ send: false, binary: [{ mime: "video/mp4", extension: ".mp4" }] });
  expect(disabled.files(peer.agentId, true)).toMatchObject({ send: false, binary: [] });
});

it("rejects malformed media, raw binary, excessive UTF-8 and failed file scanners before dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-files-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "snapshot");
  const check = (guards: OutboundGuards, body: Buffer, name = "a.txt", contentType = "text/plain") => {
    writeFileSync(path, body);
    return guards.linkFilePolicy(peer).check({ direction: "send", phase: "dispatch",
      files: [{ attachmentId: "id", name, contentType, size: body.length, sha256: "sha", path }] });
  };
  const media = filePolicy({ send: true, binary: [{ mime: "video/mp4", extension: ".mp4" }] });
  const txt = filePolicy({ send: true, textBytes: 16, scanTimeoutMs: 100 }, "timeout");
  const video = Buffer.from("000000186674797069736f6d", "hex");
  expect(await check(media, video, "a.mp4", "video/mp4")).toBe("allow");
  await expect(check(media, Buffer.from("PRIVATE"), "a.mp4", "video/mp4")).rejects.toMatchObject({ rule: "file_type_mismatch" });
  await expect(check(media, video, "a.mov", "video/mp4")).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(txt, video, "a.mp4", "video/mp4")).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(txt, video)).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(txt, Buffer.of(255))).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(txt, Buffer.alloc(17, 65))).rejects.toMatchObject({ rule: "file_text_scan_limit" });
  await expect(check(txt, Buffer.from("small"))).rejects.toMatchObject({ code: "guard_unavailable" });
  expect(await check(media, Buffer.from("small"))).toBe("allow");
  await expect(check(filePolicy({ send: true }), video, "a.mp4", "video/mp4")).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(filePolicy({ send: true }), Buffer.of(255))).rejects.toMatchObject({ rule: "file_binary_denied" });
  await expect(check(filePolicy({ send: true }, "allow"), Buffer.from("small"))).rejects.toMatchObject({ code: "guard_unavailable" });
});

it("uses the same per-peer guard selection for messages and text files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-peers-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "snapshot"), other = "11111111-1111-4111-8111-111111111111";
  const config = guardConfig.parse({
    outboundGuards: [{ ...entry("exit"), match: { agentId: other } }],
    partnerFiles: { [peer.agentId]: { send: true, textBytes: 1, scanTimeoutMs: 100 }, [other]: { send: true } },
  });
  const guards = new OutboundGuards(config.outboundGuards, config.partnerFiles);
  expect(guards.factory(peer)).toBeUndefined();
  expect(guards.factory({ ...peer, agentId: other })).toBeDefined();
  expect(guards.files(other, true)).toMatchObject({ send: true, text: true, scanText: true, textBytes: 16 * 1024 ** 2 });
  expect(guards.files(peer.agentId, true)).toMatchObject({ send: true, receive: false, text: true, scanText: false,
    textBytes: 256 * 1024 ** 2, binary: [] });
  expect(guards.files(peer.agentId, false)).toMatchObject({ send: false, text: false, scanText: false });
  const body = Buffer.from("PRIVATE 数据");
  writeFileSync(path, body);
  for (const [name, contentType] of [["a.html", "text/html"], ["b.js", "text/javascript"],
      ["c.md", "text/markdown"], ["d.json", "application/json"]]) {
    const files = [{ attachmentId: "id", name, contentType, size: body.length, sha256: "sha", path }];
    for (const phase of ["preflight", "dispatch"] as const) {
      expect(await guards.linkFilePolicy(peer).check({ direction: "send", phase, files })).toBe("allow");
    }
  }
  const guarded = guards.linkFilePolicy({ ...peer, agentId: other });
  await expect(guarded.check({ direction: "send", phase: "preflight",
    files: [{ attachmentId: "id", name: "secret.txt", contentType: "text/plain", size: body.length, sha256: "sha", path }] }))
    .rejects.toMatchObject({ code: "guard_unavailable" });
});

it("applies owner settings immediately and preserves them across restarts while reloading trusted guard settings", async () => {
  const f = await partnersFixture(cleanup);
  const id = (await f.api("/agents", { name: "External", kind: "external" })).data.agent.id;
  const path = "/agents/" + id + "/files";
  const configFile = join(f.directory, "outbound-guards.json");
  const configure = (textBytes: number, send: boolean) => writeFileSync(configFile, JSON.stringify({
    outboundGuards: [{ ...entry("allow"), match: { agentId: id } }],
    partnerFiles: { [id]: { send, textBytes, binary: [{ extension: ".mp4", mime: "video/mp4" }] } },
  }), { mode: 0o600 });
  configure(1024, true);
  await f.restart();
  const settings = () => f.mau.partners["port"].guards!;
  const policy = () => settings().linkFilePolicy({ ...peer, agentId: id });
  const patch = async (body: unknown) => {
    const response = await fetch(f.base + "/_mau/v1" + path, {
      method: "PATCH", body: JSON.stringify(body),
      headers: { authorization: "Bearer alice", "content-type": "application/json", origin: f.base, "sec-fetch-site": "same-origin" },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await f.api(path)).data).toEqual({ guarded: true, send: true, receive: false, binary: [".mp4"] });
  const initial = policy();
  expect(await patch({ receive: true })).toEqual({ guarded: true, send: true, receive: true, binary: [".mp4"] });
  expect(policy().revision).not.toBe(initial.revision);
  expect(policy().receive).toBe(true);
  expect(settings().files(id, true).textBytes).toBe(1024);
  const enabledRevision = policy().revision;
  await patch({ send: false });
  await patch({ send: true, binary: [".mp4"] });
  expect(policy().revision).not.toBe(enabledRevision);
  const closed = await patch({ send: false });
  expect(closed).toEqual({ guarded: true, send: false, receive: true, binary: [] });
  expect(policy().send).toBe(false);
  await expect(policy().check({ direction: "send", phase: "dispatch", files: [] })).rejects.toMatchObject({ rule: "file_send_disabled" });
  configure(2048, true);
  await f.restart();
  expect((await f.api(path)).data).toEqual(closed);
  expect(settings().files(id, true)).toMatchObject({ send: false, receive: true, textBytes: 2048 });
  await patch({ send: true, binary: [".pdf", ".zip"] });
  configure(4096, false);
  await f.restart();
  expect((await f.api(path)).data).toEqual({ guarded: true, send: true, receive: true, binary: [".pdf", ".zip"] });
  expect(settings().files(id, true)).toMatchObject({ send: true, receive: true, scanText: true, textBytes: 4096 });
}, 30000);
