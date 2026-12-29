import { code,mailbox,box,addresses,outbound,transport } from "../../fixtures/mail.js";
import { afterEach,expect,it,vi } from "vitest";
import { spawnSync } from "node:child_process";
import { saveWorkspaceFile } from "../../../src/browser-relay.js";
import { chmodSync,writeFileSync,existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localConnectors,startLocalConnectors } from "../../../src/local-connectors.js";
import { ConnectorError,type MailTransport } from "@olorinm/agent-connectors";
import { ConnectedApps,browserToolName } from "../../../src/connected-apps.js";
import { ConnectorAccounts } from "../../../src/connector-accounts.js";
import { DurableStore } from "../../../src/store.js";
import { alice,bob,mauFixture } from "../../fixtures/mau.js";

const embeddedService = async (owner:string, directory:string, transport:MailTransport) =>
  (await localConnectors({},owner,directory,transport))!;
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function temporary() {
  const folder = mkdtempSync(join(tmpdir(), "mau-mail-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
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
