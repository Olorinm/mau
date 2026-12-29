import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { saveWorkspaceFile } from "../src/browser-relay.js";
import { chmodSync, writeFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as see } from "@playwright/test";
import { localConnectors, startLocalConnectors } from "../src/local-connectors.js";
import { ConnectorError, mailTransport, mailConnector, remoteConnector, start, type MailTransport } from "@olorinm/agent-connectors";
import { generateSigningKey } from "@olorinm/agent-connectors/issuer";
import { privateFile } from "../src/files.js";
import { ConnectedApps, browserToolName } from "../src/connected-apps.js";
import { ConnectorAccounts } from "../src/connector-accounts.js";
import { DurableStore } from "../src/store.js";
import { alice, bob, mauFixture } from "./fixtures/mau.js";

const embeddedService = async (owner:string, directory:string, transport:MailTransport) =>
  (await localConnectors({},owner,directory,transport))!;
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
    ...mailTransport,
    verify: vi.fn(async ({ password }) => { if (password !== code) throw new ConnectorError("mail_auth_failed"); }),
    download: async () => ({ bytes: Buffer.alloc(6 * 1024 * 1024, 49), name:"report.pdf", mediaType:"application/pdf" }),
    read: vi.fn(async ({ email }) => ({ text: "Body from " + email })),
    search: vi.fn(async ({ email }) => ({ email, messages: [{ id: "123:4" }] })),
    send: vi.fn(async ({ email }) => ({ sentFrom: email })),
  };
}

it("keeps chat available without replacing lost, exposed or damaged connector keys", async () => {
  const dir = temporary(), key = join(dir, "connectors.key");
  writeFileSync(join(dir,"connectors.sqlite"), "");
  expect(await startLocalConnectors({},alice,dir)).toEqual({ connectorError:"connector_key_missing" });
  expect(existsSync(key)).toBe(false);
  writeFileSync(key, "invalid");
  chmodSync(key, 0o644);
  expect(await startLocalConnectors({},alice,dir)).toEqual({ connectorError:"connector_key_must_be_private" });
  chmodSync(key, 0o600);
  const options = await startLocalConnectors({},alice,dir);
  expect(options).toEqual({ connectorError:"connector_key_invalid" });
  const f = await mauFixture(cleanup,options,{ edgeIdentity:undefined });
  expect((await f.api("/connector-accounts")).data).toMatchObject({ configured:false, reason:"connector_key_invalid" });
  expect((await f.api("/agents")).status).toBe(200);
  expect(readFileSync(key, "utf8")).toBe("invalid");
});

it("enrolls multiple accounts per provider, rejects duplicates, and scopes single-connection changes to the owner and partner", async () => {
  const io = transport(), embedded = await embeddedService(alice, temporary(), io);
  const f = await mauFixture(cleanup, { embedded }, { edgeIdentity: undefined });
  const second = await f.service.create(alice, "second");
  const grant = (agent: string, id: string, enabled: boolean, caller = "alice") =>
    f.api(`/agents/${agent}/connectors/${id}`, { enabled }, caller, undefined, "PUT");
  const list = async () => (await f.api("/connector-accounts")).data;
  expect(await list()).toEqual({ configured: true, managedKinds: ["mail","remote"], data: [] });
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
    const mail = await embeddedService(alice, directory, io);
    const accounts = new ConnectorAccounts(mail.accounts, directory);
    const apps = new ConnectedApps(mail.apps, directory, assignments, true);
    mail.clearSigningFiles();
    return { mail, accounts, apps };
  }
  let local = await open();
  cleanup.push(() => local.mail.close());
  const a = (await local.accounts.enroll(alice,"mail", box(mailbox("one", "gmail.com")))).id;
  const b = (await local.accounts.enroll(alice,"mail", box(mailbox("two", "yeah.net")))).id;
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
  const { result: file } = await second(call(b,"download_attachment",{id:"123:4",attachmentId:"a".repeat(64)})) as {
    result:{ fileId:string; size:number; name:string; mediaType:string }
  };
  expect(file).toMatchObject({ name:"report.pdf", size:6 * 1024 * 1024 });
  expect(JSON.stringify(file).length).toBeLessThan(512);
  await expect(local.accounts.claimFile(alice,"first",file.fileId,file.size)).rejects.toThrow();
  const bytes = await local.accounts.claimFile(alice,"second",file.fileId,file.size);
  await expect(local.accounts.claimFile(alice,"second",file.fileId,file.size)).rejects.toThrow();
  if (process.getuid?.() !== 0) {
    const saved = await saveWorkspaceFile({ directory:temporary(), stageDirectory:temporary(),
      exec: async argv => {
        const out = spawnSync(process.execPath,argv.slice(1));
        return { exitCode:out.status, stdout:out.stdout.toString() };
      }, readFile: async path => readFileSync(path), writeFile: async (path,data) => writeFileSync(path,data,{flag:"r+"}),
    },file,bytes,"mail_downloads");
    expect(saved.path).toContain("mail_downloads/");
    expect(readFileSync(saved.path).equals(Buffer.alloc(file.size,49))).toBe(true);
  }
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
  await expect(local.accounts.enroll(alice,"mail", { ...box(mailbox("two", "yeah.net")), password:"bad1".repeat(4) }, b)).rejects.toThrow("mail_auth_failed");
  expect(await status()).toBe("expired");
  await local.accounts.enroll(alice,"mail", box(mailbox("two", "yeah.net")), b);
  expect(await status()).toBe("connected");
  expect(local.apps.connections("second",alice)).toEqual([b]);
  const before = await pending();
  expect(io.send).not.toHaveBeenCalled();
  expect(await local.accounts.approve(bob, before.id, before.digest)).toHaveProperty("refused");
  expect(await local.accounts.approve(alice, before.id, before.digest)).toMatchObject({outcome:{status:"completed",result:{sentFrom:mailbox("two", "yeah.net")}}});
  expect(await local.accounts.approve(alice, before.id, before.digest)).toHaveProperty("refused");
  const renewed = await pending();
  await local.accounts.enroll(alice,"mail", box(mailbox("two", "yeah.net")), b);
  expect(await local.accounts.approve(alice, renewed.id, renewed.digest)).toHaveProperty("refused");
  const revoked = await pending();
  await local.accounts.revoke(alice,b, "second");
  expect(await local.accounts.approve(alice, revoked.id, revoked.digest)).toHaveProperty("refused");
  expect(io.send).toHaveBeenCalledTimes(1);
  local.apps.assign(alice,"second",[]);
  expect(await second(call(b,"search_inbox"))).toMatchObject({ error:"connected_app_not_granted" });
  await local.accounts.action(alice,a,"disconnect");
  expect(await first(call(a,"search_inbox"))).toMatchObject({status:"failed"});
  expect((await local.accounts.enroll(alice,"mail",box(mailbox("one", "gmail.com")))).id).not.toBe(a);
  expect(await first(call(a,"search_inbox"))).toMatchObject({status:"failed"});
});

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
it.skipIf(!existsSync(webRoot + "index.html"))("manages a unified mailbox list and partner switches from real local settings", async () => {
  const io = transport(), mail = await embeddedService(alice, temporary(), io);
  const f = await mauFixture(cleanup, { embedded:mail, webRoot }, { edgeIdentity: undefined });
  await f.service.create(alice,"second");
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale:"zh-CN", reducedMotion:"reduce" });
  const errors:string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", message => {
    if (message.type() === "error") errors.push(message.location().url + " " + message.text());
  });
  page.setDefaultTimeout(4000);
  await page.addInitScript(() => sessionStorage.setItem("mau.localToken", "alice"));
  await page.goto(f.base);
  await page.getByRole("button", { name:"我", exact:true }).click({timeout:5000});
  const settings = page.getByRole("dialog", {name:"设置"});
  const button = (name: string) => settings.getByRole("button", { name, exact:true });
  await button("连接器").click();
  const provider = "邮箱（IMAP）";
  for (const [email,partner] of [[mailbox("one", "gmail.com"),"helper"],[mailbox("two", "gmail.com"),"second"],
    [mailbox("three", "163.com"),"helper"],[mailbox("four", "qq.com"),"helper"]]) {
    await button(provider!).click();
    await button("添加邮箱").click();
    const form = page.getByRole("dialog",{name:"添加邮箱"});
    await form.getByLabel("邮箱地址").fill(email!);
    const password = form.locator('input[type="password"]');
    if (email === mailbox("one", "gmail.com")) {
      // Chromium logs the intentionally rejected password as one HTTP error.
      expect(errors).toEqual([]);
      const rejected = page.waitForResponse(r => r.url().endsWith("/mailboxes") && r.request().method() === "POST");
      await password.fill("bad0".repeat(4));
      await form.getByRole("button",{name:"验证并保存"}).click();
      await see(form.getByRole("alert")).toBeVisible();
      await see(password).toHaveValue("");
      expect((await rejected).status()).toBe(400);
      expect(errors.splice(0)).toEqual([expect.stringMatching(/\/mailboxes Failed to load resource: .*400/)]);
    }
    await password.fill(code);
    await form.getByRole("button",{name:"验证并保存"}).click();
    const toggle = settings.getByRole("switch",{name:partner, exact:true});
    await see(toggle).not.toBeChecked();
    await toggle.click();
    await see(toggle).toBeChecked();
    await see(settings.getByRole("combobox",{name:"发送或回复邮件"})).toHaveText(/请求/);
    await button(provider!).click();
    await see(button(email!)).toBeVisible();
    await see(button(email!)).not.toContainText(partner!);
    await button("所有连接器").click();
  }
  await button("邮箱（IMAP）").click();
  await button(mailbox("one", "gmail.com")).click();
  await see(settings.getByRole("switch",{name:"second"})).not.toBeChecked();
  await button("断开并移除邮箱").click();
  await page.getByRole("dialog",{name:"移除此邮箱？"}).getByRole("button",{name:"移除",exact:true}).click();
  await see(button(mailbox("two", "gmail.com"))).toBeVisible();
  await see(button(mailbox("one", "gmail.com"))).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(io.send).not.toHaveBeenCalled();
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("uses the same external service for OAuth providers, IMAP and managed remote MCP in light and dark settings", async () => {
  const dir = temporary(), io = transport();
  const [caller, authority] = await Promise.all([generateSigningKey("caller"),generateSigningKey("authority")]);
  const trust = { issuer:"fixture", audience:"connectors" };
  const callerKeyFile = join(dir,"caller.json"), authorityKeyFile = join(dir,"authority.json");
  privateFile(callerKeyFile,caller.privateJwk);
  privateFile(authorityKeyFile,authority.privateJwk);
  const preset = ["google","feishu","github","notion"];
  const ok = async () => ({ status:"connected" });
  const service = await start({ listen:{ host:"127.0.0.1",port:0 }, stateDirectory:dir,
    encryption:{provider:"development-file",key:Buffer.alloc(32,8)},
    trust:{...trust,callerKeys:{keys:[caller.publicJwk]},authorityKeys:{keys:[authority.publicJwk]}},
    connections:preset.map(kind=>({kind,owner:alice,id:kind==="google"?"gmail-oauth":kind,label:kind==="google"?"Gmail":kind})) },
    [...preset.map(kind=>({kind,tools:[],account:{status:ok,connect:ok,disconnect:ok}})),mailConnector(io),
      remoteConnector("remote",{fetch:async (_url,init) => {
        if (init?.method !== "POST") return new Response(null,{status:405});
        const { method, id } = JSON.parse(String(init.body));
        if (method === "notifications/initialized") return new Response(null,{status:202});
        const result = method === "initialize" ? { protocolVersion:"2025-03-26", serverInfo:{ name:"fixture",version:"1" }, capabilities:{ tools:{} } }
          : { tools:[{ name:"lookup",inputSchema:{type:"object"} }] };
        return Response.json({ jsonrpc:"2.0",id,result });
      }, redirectUrl:"https://owner.example.test/oauth/callback"})]);
  cleanup.push(()=>service.close());
  const options = {connectorAccounts:{...trust,url:service.url,authorityKeyFile,consentOrigins:["https://auth.example.test"]},
    connectedApps:{...trust,url:service.url,callerKeyFile,browserConnections:[]}};
  expect(await localConnectors(options,alice,dir)).toBeUndefined();
  const f = await mauFixture(cleanup,{webRoot},options);
  const gmail = await f.api("/mailboxes",box(addresses[0]!));
  const netease = await f.api("/mailboxes",box(addresses[2]!));
  expect([gmail.status,netease.status]).toEqual([200,200]);
  const assigned = ["gmail-oauth",gmail.data.id,netease.data.id];
  expect((await f.api(`/agents/${f.agent.id}/connectors`,{connections:assigned},"alice",undefined,"PUT")).status).toBe(200);
  const browser = await chromium.launch();
  cleanup.push(()=>browser.close());
  const token = ["mcp","fixture","credential"].join("-");
  for (const theme of ["light","dark"] as const) {
    const page = await browser.newPage({locale:"zh-CN",extraHTTPHeaders:f.edgeHeaders({}),colorScheme:theme,
      reducedMotion:"reduce",viewport:{width:1220,height:940}});
    const errors:string[] = [];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const shot = async (name:string) => {
      if (!process.env.MAU_SETTINGS_SHOTS) return;
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({path:join(process.env.MAU_SETTINGS_SHOTS,theme+"-"+name+".png"), animations:"disabled"});
    };
    page.setDefaultTimeout(12000);
    await page.goto(f.base);
    await page.getByRole("button",{name:"我",exact:true}).click();
    const settings = page.getByRole("dialog",{name:"设置"});
    const button = (name:string) => settings.getByRole("button",{name,exact:true});
    await button("连接器").click();
    for (const product of ["Gmail","邮箱（IMAP）","远程 MCP"]) await see(button(product)).toBeVisible();
    await see(settings.getByText(`已连接 ${theme === "light" ? 2 : 3} 个邮箱`, { exact: true })).toBeVisible();
    await shot("directory");
    await button("Gmail").click();
    const oauth = settings.getByRole("switch", {name:"helper",exact:true});
    await see(oauth).toBeChecked();
    await oauth.click();
    await see(oauth).not.toBeChecked();
    const current = (await f.api("/connector-accounts")).data.data;
    expect(current.find((a:any) => a.id === "gmail-oauth").assignedAgents ?? []).toEqual([]);
    expect(current.find((a:any) => a.id === gmail.data.id).assignedAgents).toEqual([f.agent.id]);
    await oauth.click();
    await see(oauth).toBeChecked();
    await button("所有连接器").click();
    const checkFields = async () => {
      const form = page.locator(".mau-mail-form");
      await see(form.getByRole("combobox")).toBeVisible();
      for (const width of [390,1220]) {
        await page.setViewportSize({ width, height:940 });
        await see.poll(() => form.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const fields = Array.from(el.querySelectorAll(":scope > label input, .agent-select-trigger"));
          const first = fields[0]!.getBoundingClientRect();
          return fields.length >= 3 && el.scrollWidth <= el.clientWidth && first.left > rect.left && first.right < rect.right &&
            fields.every(field => {
              const { left, right, height } = field.getBoundingClientRect();
              return left === first.left && right === first.right && height === first.height;
            });
        })).toBe(true);
      }
    };
    await button("邮箱（IMAP）").click();
    await see(button(addresses[0]!)).toBeVisible();
    await see(button(addresses[2]!)).toBeVisible();
    await button("添加邮箱").click();
    const modal = page.getByRole("dialog",{name:"添加邮箱"});
    await checkFields();
    await see(modal.getByLabel("IMAP 服务器")).toHaveCount(0);
    await see(modal.locator(".mau-app-mark-mail")).toHaveCSS("color", "rgb(50, 106, 207)");
    await modal.getByLabel("邮箱地址").fill("person@qq.com");
    await see(modal.getByLabel("SMTP 服务器")).toHaveCount(0);
    const email = "user-"+theme+"@example.test";
    await modal.getByLabel("邮箱地址").fill(email);
    await modal.getByLabel("IMAP 服务器").fill("imap.example.test");
    await modal.getByLabel("SMTP 服务器").fill("smtp.example.test");
    await shot("mailbox");
    await modal.getByLabel("应用密码").fill(code);
    await modal.getByRole("button",{name:"验证并保存"}).click();
    const grant = settings.getByRole("switch",{name:"helper",exact:true});
    await grant.click();
    await see(grant).toBeChecked();
    await see(settings.getByRole("combobox",{name:"下载附件"})).toBeVisible();
    await shot("policy");
    await button("更新授权").click();
    const update = page.getByRole("dialog",{name:"更新邮箱授权"});
    await see(update.getByLabel("SMTP 服务器")).toHaveValue("smtp.example.test");
    await see(update.getByLabel("应用密码")).toHaveValue("");
    await update.getByRole("button",{name:"取消"}).click();
    await button("邮箱（IMAP）").click();
    await button("所有连接器").click();
    await button("远程 MCP").click();
    await button("添加服务器").click();
    const remote = page.getByRole("dialog",{name:"添加远程 MCP"});
    await checkFields();
    await remote.getByLabel("名称").fill("Fixture "+theme);
    await remote.getByLabel("服务地址").fill("https://tools.example.test/mcp");
    await remote.getByRole("combobox",{name:"授权方式"}).click();
    await page.getByRole("option",{name:"Bearer Token"}).click();
    await remote.getByLabel("只读工具").fill("lookup, search");
    await shot("remote");
    await remote.locator('input[name="token"]').fill(token);
    await remote.getByRole("button",{name:"保存"}).click();
    await button("编辑").click();
    const edit = page.getByRole("dialog",{name:"编辑服务器"});
    await see(edit.locator('input[name="token"]')).toHaveValue("");
    await see(edit.getByLabel("只读工具")).toHaveValue("lookup, search");
    await edit.getByRole("button",{name:"取消"}).click();
    const all = (await f.api("/connector-accounts")).data;
    const data = JSON.stringify(all);
    expect(data).not.toContain(token);
    expect(data).not.toContain(code);
    for (const id of assigned)
      expect(all.data.find((a:any)=>a.id === id).assignedAgents).toEqual([f.agent.id]);
    expect(all.data.find((a:any)=>a.account?.email === email).assignedAgents).toEqual([f.agent.id]);
    expect(all.data.map((a:any)=>a.kind)).toEqual(expect.arrayContaining([...preset,"remote","mail"]));
    expect(errors).toEqual([]);
    await page.close();
  }
}, 90000);
