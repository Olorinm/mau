import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TLSSocket } from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { mailTransport, normalizeMailbox, type Mailbox } from "../src/mail-transport.js";

// Use the actual IMAP, MIME and SMTP implementations. Only replace the provider endpoints,
// with two TLS listeners on loopback and a fresh certificate trusted only for these connections.
const local = vi.hoisted(() => ({ imap: 0, smtp: 0, ca: Buffer.alloc(0), hosts: [] as string[] }));
vi.mock("imapflow", async importOriginal => {
  const { ImapFlow } = await importOriginal<typeof import("imapflow")>();
  return { ImapFlow: class extends ImapFlow {
    constructor(options: ConstructorParameters<typeof ImapFlow>[0]) {
      local.hosts.push(options.host + ":" + options.port);
      super({ ...options, host: "127.0.0.1", port: local.imap, tls: { ...options.tls, ca: local.ca } });
    }
  } };
});
vi.mock("nodemailer", async importOriginal => {
  const { createTransport } = await importOriginal<typeof import("nodemailer")>();
  return { createTransport: (options: import("nodemailer").SMTPTransportOptions) => {
    local.hosts.push(options.host + ":" + options.port);
    return createTransport({ ...options, host: "127.0.0.1", port: local.smtp, tls: { ...options.tls, ca: local.ca } });
  } };
});
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

it("uses fixed TLS providers, EXAMINE and PEEK, parses MIME and submits only the approved sender and recipient", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mau-mail-tls-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir,"tls.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n");
  execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-config","tls.cnf",
    "-subj","/CN=localhost","-keyout","key","-out","cert"], { cwd: dir, stdio: "ignore" });
  local.ca = readFileSync(join(dir,"cert"));
  async function listen(greeting: string, handler: (socket: TLSSocket) => (line: string) => void) {
    const server = createServer({ key: readFileSync(join(dir,"key")), cert: local.ca }, socket => {
      const line = handler(socket);
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", chunk => {
        const lines = (buffer + chunk.toString()).split("\r\n");
        buffer = lines.pop()!;
        for (const command of lines) line(command);
      });
      socket.write(greeting + "\r\n");
    });
    cleanup.push(() => { server.close(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as {port:number}).port;
  }
  const commands: string[] = [], envelope: string[] = [], deliveries: string[] = [];
  const source = "From: Test <test@example.test>\r\nSubject: Hello\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nAn inbox fixture.\r\n";
  local.imap = await listen("* OK Ready", socket => line => {
    const [tag, verb] = line.split(" ");
    if (verb !== "LOGIN") commands.push(line);
    const reply = (value: string) => socket.write("* " + value + "\r\n");
    switch (verb) {
      case "CAPABILITY": reply("CAPABILITY IMAP4rev1 ID NAMESPACE"); break;
      case "ID": reply("ID NIL"); break;
      case "NAMESPACE": reply('NAMESPACE (("" "/")) NIL NIL'); break;
      case "LIST": reply('LIST (\\HasNoChildren) "/" "INBOX"'); break;
      case "EXAMINE": reply("1 EXISTS"); reply("OK [UIDVALIDITY 123] valid"); break;
      case "UID":
        if (line.includes(" SEARCH ")) reply("SEARCH 4");
        else if (line.includes("BODY.PEEK")) reply(`1 FETCH (UID 4 RFC822.SIZE ${source.length} BODY[]<0> {${source.length}}\r\n${source})`);
        else reply('1 FETCH (UID 4 FLAGS () ENVELOPE (NIL "Hello" (("Test" NIL "test" "example.test")) NIL NIL NIL NIL NIL NIL NIL))');
        break;
    }
    socket.write(tag + " OK done\r\n");
  });
  local.smtp = await listen("220 fixture SMTP", socket => {
    let data: string[] | undefined, auth = false;
    return line => {
      if (data && line !== ".") { data.push(line); return; }
      if (data) { deliveries.push(data.join("\n")); data = undefined; }
      if (line.startsWith("EHLO")) socket.write("250-fixture\r\n250 AUTH PLAIN\r\n");
      else if (line === "AUTH PLAIN") { auth = true; socket.write("334 \r\n"); }
      else if (auth || line.startsWith("AUTH PLAIN ")) { auth = false; socket.write("235 OK\r\n"); }
      else if (line === "QUIT") socket.end("221 Bye\r\n");
      else if (line === "DATA") { data = []; socket.write("354 Send\r\n"); }
      else { if (/^(MAIL FROM|RCPT TO)/.test(line)) envelope.push(line); socket.write("250 OK\r\n"); }
    };
  });
  const email = (domain: string) => ["mau.fixture", domain].join("@");
  const mailbox: Mailbox = normalizeMailbox({ email: email("163.com"), provider: "netease", password: "mock".repeat(4) });
  const gmail = normalizeMailbox({ email: email("gmail.com"), provider: "gmail", password: "mock ".repeat(4) });
  expect(gmail.password).toBe("mock".repeat(4));
  const signal = AbortSignal.timeout(10_000);
  await mailTransport.verify(mailbox, signal);
  await mailTransport.verify(gmail, signal);
  expect(local.hosts).toEqual(["imap.163.com:993","smtp.163.com:465","imap.gmail.com:993","smtp.gmail.com:465"]);
  expect(deliveries).toEqual([]);
  expect(await mailTransport.search(mailbox, { unread: true }, signal)).toMatchObject({
    total: 1, messages: [{id:"123:4",subject:"Hello",from:"test@example.test",unread:true}],
  });
  await expect(mailTransport.read(mailbox, { id:"124:4" }, signal)).rejects.toMatchObject({code:"mail_message_stale"});
  expect(await mailTransport.read(mailbox, { id:"123:4" }, signal)).toMatchObject({text: expect.stringContaining("An inbox fixture.")});
  expect(commands.some(command => command.includes(" ID ") && command.includes("Mau"))).toBe(true);
  expect(commands.some(command => command.includes(" EXAMINE "))).toBe(true);
  expect(commands.some(command => command.includes(" SELECT "))).toBe(false);
  expect(commands.some(command => command.includes("BODY.PEEK"))).toBe(true);
  expect(await mailTransport.send(mailbox, {to:"person@example.test",subject:"Fixture",text:"Demo"}, signal)).toMatchObject({accepted:1});
  expect(envelope).toEqual([`MAIL FROM:<${mailbox.email}>`, "RCPT TO:<person@example.test>"]);
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]).toContain("Subject: Fixture");
}, 15000);
