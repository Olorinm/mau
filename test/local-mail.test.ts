import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as see } from "@playwright/test";
import { ConnectorError } from "@olorinm/agent-connectors";
import { LocalMail } from "../src/local-mail.js";
import { type MailTransport } from "../src/mail-transport.js";
import { ConnectedApps, browserToolName } from "../src/connected-apps.js";
import { ConnectorAccounts } from "../src/connector-accounts.js";
import { DurableStore } from "../src/store.js";
import { alice, bob, mauFixture } from "./fixtures/mau.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function temporary() {
  const folder = mkdtempSync(join(tmpdir(), "mau-mail-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}
const code = "mock".repeat(4);
const mailbox = (user: string, domain: string) => [user + ".mau.fixture", domain].join("@");
const box = (email: string) => ({ email, password: code, provider: email.endsWith("@gmail.com") ? "gmail" as const : "netease" as const });
const addresses = [mailbox("one", "gmail.com"), mailbox("two", "gmail.com"), mailbox("three", "163.com"), mailbox("four", "126.com")];
const outbound = { to: "recipient@example.test", subject: "Meeting", text: "Can we talk?" };
function transport(): MailTransport {
  return {
    verify: vi.fn(async ({ password }) => { if (password !== code) throw new ConnectorError("mail_auth_failed"); }),
    read: vi.fn(async ({ email }) => ({ text: "Body from " + email })),
    search: vi.fn(async ({ email }) => ({ email, messages: [{ id: "123:4" }] })),
    send: vi.fn(async ({ email }) => ({ sentFrom: email })),
  };
}

it("enrolls multiple accounts per provider, rejects duplicates, and scopes single-connection changes to the owner and partner", async () => {
  const io = transport(), localMail = await LocalMail.start(alice, temporary(), io);
  const f = await mauFixture(cleanup, { localMail }, { edgeIdentity: undefined });
  const second = await f.service.create(alice, "second");
  const grant = (agent: string, id: string, enabled: boolean, caller = "alice") =>
    f.api(`/agents/${agent}/connectors/${id}`, { enabled }, caller, undefined, "PUT");
  const list = async () => (await f.api("/connector-accounts")).data;
  expect(await list()).toEqual({ configured: true, localMail: true, data: [] });
  const ids: string[] = [];
  for (const email of addresses) {
    const saved = await f.api("/mailboxes", box(email));
    expect(saved.status).toBe(200);
    expect(Object.keys(saved.data)).toEqual(["id"]);
    ids.push(saved.data.id);
  }
  const [a,b,c,d] = ids as [string,string,string,string];
  expect(new Set(ids).size).toBe(4);
  expect((await f.api("/mailboxes", box(mailbox("ONE", "gmail.com")))).data.error).toBe("mail_already_connected");
  expect((await f.api("/mailboxes", box(mailbox("other", "163.com")), "bob")).status).toBe(403);
  expect((await f.api("/mailboxes", { ...box(mailbox("other", "163.com")), host: "localhost" })).status).toBe(400);
  expect((await f.api("/mailboxes", box("other@163.com.example.test"))).data.error).toBe("mail_domain_invalid");
  expect((await f.api("/mailboxes", { ...box(mailbox("other", "163.com")), provider: "gmail" })).status).toBe(400);
  expect((await f.api("/mailboxes", { ...box(mailbox("other", "163.com")), password: "wrong" })).data.error).toBe("mail_code_invalid");
  expect(io.verify).toHaveBeenCalledTimes(4);
  expect((await f.api("/mailboxes", { ...box(mailbox("other", "163.com")), password: "bad0".repeat(4) })).data.error).toBe("mail_auth_failed");
  expect((await list()).data).toHaveLength(4);
  expect((await f.api("/connector-accounts", undefined, "bob")).data.data).toEqual([]);
  expect((await grant(f.agent.id, a, true, "bob")).status).toBeGreaterThanOrEqual(400);
  expect((await grant(f.agent.id, "missing", true)).status).toBe(400);
  expect((await grant(f.agent.id, a, true)).status).toBe(200);
  expect((await grant(f.agent.id, c, true)).data.connections).toEqual([a,c]);
  expect((await grant(second.id, b, true)).status).toBe(200);
  expect((await grant(second.id, d, true)).data.connections).toEqual([b,d]);
  expect((await grant(second.id, a, true)).data.connections).toEqual([b,d,a]);
  expect((await grant(f.agent.id, a, false)).data.connections).toEqual([c]);
  const result = await list();
  expect(JSON.stringify(result)).not.toContain(code);
  expect(result.data.map((x: any) => [x.account.email, x.assignedAgents])).toEqual([
    [addresses[0],[second.id]], [addresses[1],[second.id]], [addresses[2],[f.agent.id]], [addresses[3],[second.id]],
  ]);
  expect((await f.api("/mailboxes", { ...box(addresses[1]!), replace: a })).status).toBe(409);
  expect((await f.api("/mailboxes", { ...box(addresses[0]!), replace: a })).data).toEqual({ id: a });
  expect((await f.api("/connector-accounts/" + a + "/disconnect", {}, "bob")).status).toBe(404);
  expect((await f.api("/connector-accounts/" + a + "/disconnect", {})).status).toBe(200);
  expect((await f.api(`/agents/${second.id}/connectors`)).data.connections).toEqual([b,d]);
  expect((await list()).data).toHaveLength(3);
  expect(io.send).not.toHaveBeenCalled();
});

it("uses real signed Agent Kit calls, separate policies and single-use approvals, with encrypted persistence and revocation", async () => {
  const directory = temporary(), io = transport();
  const assignments = new DurableStore(":memory:", "mail");
  cleanup.push(() => assignments.close());
  async function open() {
    const mail = await LocalMail.start(alice, directory, io);
    const accounts = new ConnectorAccounts(mail.accounts, directory);
    const apps = new ConnectedApps(mail.apps, directory, assignments, true);
    mail.clearSigningFiles();
    return { mail, accounts, apps };
  }
  let local = await open();
  cleanup.push(() => local.mail.close());
  const a = (await local.mail.bind(alice, box(mailbox("one", "gmail.com")))).id;
  const b = (await local.mail.bind(alice, box(mailbox("two", "yeah.net")))).id;
  local.apps.assign(alice, "first", [a]);
  local.apps.assign(alice, "second", [b]);
  await local.accounts.setPolicy(alice, a, { settings: { "mail.send": "deny" } });
  await local.mail.close();
  for (const path of readdirSync(directory)) {
    const file = join(directory, path);
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file).includes(code)).toBe(false);
  }
  local = await open();
  expect((await local.accounts.list(alice)).data.map(c => c.account?.email)).toEqual([mailbox("one", "gmail.com"),mailbox("two", "yeah.net")]);
  const first = local.apps.reader("first",alice)!, second = local.apps.reader("second",alice)!;
  const call = (id: string, name: string, args = {}) => ({ action: "call" as const, name: browserToolName(id, name), arguments: args });
  const write = { write: true };
  expect(await local.apps.reader("first", bob)!({action:"tools"})).toMatchObject({error:"connected_app_not_granted"});
  local.apps.accountEmails = async owner => new Map((await local.accounts.list(owner)).data.map(entry => [entry.id, entry.account?.email ?? ""]));
  expect(await first({ action: "accounts" })).toMatchObject({ accounts: [{ id: a, email: mailbox("one", "gmail.com") }] });
  expect(await second({ action: "accounts" })).toMatchObject({ accounts: [{ id: b, email: mailbox("two", "yeah.net") }] });
  const catalog = JSON.stringify(await first({ action: "tools" }, undefined, write));
  expect(catalog).toContain(mailbox("one", "gmail.com"));
  expect(catalog).not.toContain(mailbox("two", "yeah.net"));
  expect(catalog).not.toContain("send_message");
  expect(catalog).not.toContain(code);
  expect(await first(call(b,"search_inbox"))).toMatchObject({ status:"failed" });
  expect(io.search).not.toHaveBeenCalled();
  expect(await first(call(a,"search_inbox"))).toMatchObject({ result: {email:mailbox("one", "gmail.com")} });
  expect(await second(call(b,"read_message",{id:"123:4"}))).toMatchObject({ result: { text:"Body from " + mailbox("two", "yeah.net") } });
  expect(await first(call(a,"send_message",outbound), undefined, write)).toMatchObject({error:"connector_operation_denied"});
  expect(await second(call(b,"send_message",outbound))).toMatchObject({status:"failed"});
  expect(await second(call(b,"send_message",{ ...outbound, from:mailbox("one", "gmail.com") }), undefined, write)).toMatchObject({error:"invalid_arguments"});
  expect(await second(call(b,"send_message",{ ...outbound, subject:"x\r\nBcc: a@b.test" }), undefined, write)).toMatchObject({error:"invalid_arguments"});
  async function pending() {
    const reply = await second(call(b,"send_message",outbound), undefined, write) as { operationId:string };
    expect(reply).toMatchObject({status:"approval_required"});
    const view = (await local.accounts.operation(reply.operationId))!;
    expect(view.summary).toContain(mailbox("two", "yeah.net"));
    return view;
  }
  vi.mocked(io.search).mockRejectedValueOnce(new ConnectorError("mail_auth_failed"));
  expect(await second(call(b,"search_inbox"))).toMatchObject({error:"mail_auth_failed"});
  const status = async () => (await local.accounts.list(alice)).data.find(c => c.id === b)?.state;
  expect(await status()).toBe("expired");
  await expect(local.mail.bind(alice, { ...box(mailbox("two", "yeah.net")), password:"bad1".repeat(4) }, b)).rejects.toThrow("mail_auth_failed");
  expect(await status()).toBe("expired");
  await local.mail.bind(alice, box(mailbox("two", "yeah.net")), b);
  expect(await status()).toBe("connected");
  expect(local.apps.connections("second",alice)).toEqual([b]);
  const before = await pending();
  expect(io.send).not.toHaveBeenCalled();
  expect(await local.accounts.approve(bob, before.id, before.digest)).toHaveProperty("refused");
  expect(await local.accounts.approve(alice, before.id, before.digest)).toMatchObject({outcome:{status:"completed",result:{sentFrom:mailbox("two", "yeah.net")}}});
  expect(await local.accounts.approve(alice, before.id, before.digest)).toHaveProperty("refused");
  const renewed = await pending();
  await local.mail.bind(alice, box(mailbox("two", "yeah.net")), b);
  expect(await local.accounts.approve(alice, renewed.id, renewed.digest)).toHaveProperty("refused");
  const revoked = await pending();
  local.mail.revoke(b, "second");
  expect(await local.accounts.approve(alice, revoked.id, revoked.digest)).toHaveProperty("refused");
  expect(io.send).toHaveBeenCalledTimes(1);
  local.apps.assign(alice,"second",[]);
  expect(await second(call(b,"search_inbox"))).toMatchObject({ error:"connected_app_not_granted" });
  local.mail.remove(alice,a);
  expect(await first(call(a,"search_inbox"))).toMatchObject({status:"failed"});
  expect((await local.mail.bind(alice,box(mailbox("one", "gmail.com")))).id).not.toBe(a);
  expect(await first(call(a,"search_inbox"))).toMatchObject({status:"failed"});
});

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
it.skipIf(!existsSync(webRoot + "index.html"))("manages two provider lists and partner switches from real local settings", async () => {
  const io = transport(), mail = await LocalMail.start(alice, temporary(), io);
  const f = await mauFixture(cleanup, { localMail:mail, webRoot }, { edgeIdentity: undefined });
  await f.service.create(alice,"second");
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale:"zh-CN", reducedMotion:"reduce" });
  const errors:string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(4000);
  await page.addInitScript(() => sessionStorage.setItem("mau.localToken", "alice"));
  await page.goto(f.base);
  await page.getByRole("button", { name:"我", exact:true }).click({timeout:5000});
  const settings = page.getByRole("dialog", {name:"设置"});
  const button = (name: string) => settings.getByRole("button", { name, exact:true });
  await button("连接器").click();
  for (const [email,provider,partner] of [[mailbox("one", "gmail.com"),"Gmail","helper"],[mailbox("two", "gmail.com"),"Gmail","second"],[mailbox("three", "163.com"),"网易邮箱","helper"]]) {
    await button(provider!).click();
    await button("添加邮箱").click();
    const form = page.getByRole("dialog",{name:"添加 " + provider});
    await form.getByLabel("邮箱地址").fill(email!);
    const password = form.locator('input[type="password"]');
    if (email === mailbox("one", "gmail.com")) {
      await password.fill("bad0".repeat(4));
      await form.getByRole("button",{name:"验证并保存"}).click();
      await see(form.getByRole("alert")).toBeVisible();
      await see(password).toHaveValue("");
    }
    await password.fill(code);
    await form.getByRole("button",{name:"验证并保存"}).click();
    const toggle = settings.getByRole("switch",{name:partner, exact:true});
    await see(toggle).not.toBeChecked();
    await toggle.click();
    await see(toggle).toBeChecked();
    await see(settings.getByRole("combobox",{name:"发送邮件"})).toHaveText(/请求/);
    await button(provider!).click();
    await see(button(email!)).toBeVisible();
    await button("所有连接器").click();
  }
  await button("Gmail").click();
  await button(mailbox("one", "gmail.com")).click();
  await see(settings.getByRole("switch",{name:"second"})).not.toBeChecked();
  await button("断开并移除邮箱").click();
  await page.getByRole("dialog",{name:"移除此邮箱？"}).getByRole("button",{name:"移除",exact:true}).click();
  await see(button(mailbox("two", "gmail.com"))).toBeVisible();
  await see(button(mailbox("one", "gmail.com"))).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(io.send).not.toHaveBeenCalled();
}, 30000);
