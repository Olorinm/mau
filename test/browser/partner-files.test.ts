import { see, session } from "./session.js";
import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startAgentHostServer } from "@olorinm/agent-host/server";
import { terminal } from "../fixtures/channel-terminal.mjs";
import { mauFixture, alice } from "../fixtures/mau.js";
import { privateFile } from "../../src/files.js";
import { ledgerApi } from "../../web/src/api/ledger";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});
const hash = async (path: string) => {
  const sha = createHash("sha256");
  for await (const bytes of createReadStream(path)) sha.update(bytes);
  return sha.digest("hex");
};

it.skipIf(!process.env.CLAUDE_CHANNEL_ROOT).each(["unguarded", "guarded", "message-only"])(
  "checks %s delivery through native partner tools, OpenSSH and Web",
  async (mode) => {
    const guarded = mode !== "unguarded";
    const remote = await terminal(resolve(process.env.CLAUDE_CHANNEL_ROOT!), cleanup);
    const cwd = join(remote.home, "sender"),
      token = randomUUID(),
      turns: any[] = [];
    await mkdir(cwd);
    const held = Promise.withResolvers<void>();
    const host = await startAgentHostServer({
      token,
      stateDirectory: join(remote.home, "sender-state"),
      workspaceFiles: true,
      runtimes: [
        {
          id: "personal",
          kernel: "codex",
          configurationKey: "test",
          cwd,
          inputItems: true,
          inputs: { attachments: true, images: "workspace" },
          inspect: async () => ({ available: true }),
          close() {},
          async *run(turn) {
            const { runId } = turn;
            turns.push(turn);
            if (turns.length === 1) await held.promise;
            yield { type: "model.response", runId, text: "收到" };
            yield { type: "turn.finished", runId, outcome: { status: "completed" } };
          },
        },
      ],
    });
    cleanup.push(() => host.close());
    const send = fetch;
    const f = await mauFixture(
      cleanup,
      {
        start: true, webRoot: resolve("web/dist"),
        hostCapabilities: { runIdempotency: true, streamFiles: true, inputItems: true },
        runtime: { kernel: "codex", inputs: { attachments: true, images: "workspace" } },
        host(url, init) {
          const headers = new Headers(init?.headers);
          headers.set("authorization", "Bearer " + token);
          return send(host.url + url.pathname.replace(/^\/[^/]+/, "") + url.search, { ...init, headers });
        },
      },
      { nativeWork: { partnerTools: true } },
    );
    cleanup.push(() => held.resolve());
    const created = await f.api("/agents", { name: "Remote", kind: "external" });
    const id = created.data.agent.id;
    const audit = join(remote.home, "audit");
    const script = `
    const fs=require("node:fs"), v=JSON.parse(fs.readFileSync(0,"utf8"));
    const blocked=v.operation==="file.upload" && v.payload.files.some(f=>fs.readFileSync(f.path,"utf8").includes("PRIVATE"));
    if(v.operation==="file.upload") fs.appendFileSync(process.argv[1],v.phase+" "+blocked+"\\n");
    if(v.operation==="agent.message") fs.appendFileSync(process.argv[1],"message "+v.phase+"\\n");
    const operations=process.argv[2]==="message-only"?["agent.message"]:["agent.message","file.upload"];
    console.log(JSON.stringify(v.operation==="capabilities"?{version:1,policyVersion:"test",operations}:
      blocked?{version:1,decision:"block",code:"private"}:{version:1,decision:"allow"}));
  `;
    privateFile(join(f.directory, "outbound-guards.json"), {
      outboundGuards: guarded
        ? [{ command: [process.execPath, "-e", script, audit, mode], match: { agentId: id }, timeoutMs: 5000 }]
        : [],
      partnerFiles: {
        [id]: { textBytes: 64 },
      },
    });
    await f.restart();
    expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
    expect((await f.settled()).state).toBe("ready");
    const wait = async (read: () => unknown, label: string) => {
      for (let n = 0; n < 800; n++) {
        const value = await read();
        if (value) return value;
        await sleep(25);
      }
      throw Error(label + " " + JSON.stringify(f.mau.partners.messages(alice)).slice(0, 750));
    };
    await remote.connect(f.base, created.data.pairing.code);
    await wait(async () => (await f.api("/agents/" + id)).data.connection === "online", "pair");
    const web = ledgerApi("alice", f.base + "/_agent-router/v1/web");
    const chat = "dm:" + f.agent.id;
    await web.openDm(f.agent.id);
    const secret = await web.uploadAttachment(new Blob(["PRIVATE"], { type: "text/plain" }), "secret.txt");
    await web.send(chat, { text: "发文件", attachments: [secret.attachmentId], idempotencyKey: randomUUID() });
    await wait(() => turns[0], "initial turn");
    const turn = turns[0];
    const call = async (args: any) => {
      const tool = turn.tools.find((t: any) => t.name === "partners");
      const result = await tool.execute(args, {
        sessionId: turn.sessionId,
        runId: turn.runId,
        threadId: "t",
        turnId: "u",
        callId: randomUUID(),
        signal: turn.signal,
      });
      return JSON.parse(result.contentItems[0].text);
    };
    const remoteFiles = async (roster: { name?: string }) => (await call({ roster })).partners.find((p: any) => p.name === "Remote").files;
    expect(await remoteFiles({})).toEqual({ send: false });
    const rosterFiles = () => remoteFiles({ name: "Remote" });
    expect(await rosterFiles()).toMatchObject({ send: false, receive: false });
    const settings = await fetch(f.base + "/_mau/v1/agents/" + id + "/files", {
      method: "PATCH",
      headers: { authorization: "Bearer alice", "content-type": "application/json", origin: f.base, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ send: true, receive: true, binary: [".mp4"] }),
    });
    expect(settings.status).toBe(200);
    expect(await rosterFiles()).toMatchObject({
      send: true,
      receive: true,
      text: true,
      scanText: guarded,
      textBytes: guarded ? 64 : 256 * 1024 ** 2,
    });
    const message = (...attachments: any[]) =>
      call({ message: { to: "Remote", text: guarded ? "" : "Send these files", attachments } });
    if (mode === "message-only") {
      expect(await message({ attachmentId: secret.attachmentId })).toMatchObject({ code: "guard_unavailable" });
      expect(f.mau.partners.messages(alice)).toHaveLength(0);
      return;
    }
    if (guarded) {
      expect(await message({ attachmentId: secret.attachmentId })).toMatchObject({ code: "file_content_blocked" });
      await writeFile(join(cwd, "large.txt"), "x".repeat(65));
      expect(await message({ path: "large.txt" })).toMatchObject({ code: "file_text_scan_limit" });
    }
    // Cross the default 16 MiB scan ceiling as well as this peer's configured 64-byte threshold.
    const notes = guarded ? "ok" : "PRIVATE" + "x".repeat(16 * 1024 ** 2);
    await writeFile(join(cwd, "notes.txt"), notes);
    const source = join(cwd, "clip.mp4"),
      fd = await open(source, "wx");
    await fd.truncate(Number(process.env.TEST_MIB ?? 1) * 1024 ** 2);
    await fd.write(Buffer.from("000000186674797069736f6d", "hex"));
    await fd.close();
    const sha = await hash(source);
    const receipt = await message(
      { path: "notes.txt" },
      { path: "clip.mp4" },
      ...(guarded ? [] : [{ attachmentId: secret.attachmentId }]),
    );
    expect(receipt).toMatchObject({ messageId: expect.any(String) });
    held.resolve();
    const request = (await remote.read()).params;
    const { ticket } = request.meta;
    const inbox = join(remote.cwd, "inbox", ticket);
    expect(await hash(join(inbox, "02-clip.mp4"))).toBe(sha);
    expect(await hash(join(inbox, "01-notes.txt"))).toBe(await hash(join(cwd, "notes.txt")));
    if (!guarded) {
      expect(request.content).toContain("Send these files");
      expect(await readFile(join(inbox, "03-secret.txt"), "utf8")).toBe("PRIVATE");
    }
    const out = join(remote.cwd, "outbox", ticket);
    await copyFile(join(inbox, "02-clip.mp4"), join(out, "return.mp4"));
    await writeFile(join(out, "report.html"), "<script>window.foreign = true</script>");
    const browser = session(cleanup);
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1180, height: 820 },
      extraHTTPHeaders: f.edgeHeaders(),
    });
    const webm = await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      const stream = canvas.captureStream(10),
        recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const done = new Promise<number[]>((resolve) => {
        recorder.ondataavailable = async (e) => resolve(Array.from(new Uint8Array(await e.data.arrayBuffer())));
      });
      recorder.start();
      ctx.fillStyle = "#068576";
      ctx.fillRect(0, 0, 300, 150);
      await new Promise((resolve) => setTimeout(resolve, 300));
      recorder.stop();
      return done;
    });
    await writeFile(join(out, "preview.webm"), Buffer.from(webm));
    remote.reply(ticket, ["return.mp4", "report.html", "preview.webm"]);
    expect((await remote.read()).result.isError).not.toBe(true);
    await wait(() => turns[1], "return");
    const files = turns[1].workspaceAttachments;
    expect(files[0].path).toContain("/.agent-host/attachments/");
    expect(files[0].path).toContain("/" + sha + "/return.mp4");
    expect(await hash(files[0].path)).toBe(sha);
    const events = (await web.events(chat, { limit: 100 })).events;
    const reply = events.find((event: any) => event.display?.partnerResults) as any;
    expect(reply.attachments.map((file: any) => file.name)).toEqual(["return.mp4", "report.html", "preview.webm"]);
    expect(reply.display.partnerResults[0].answer).toContain("return.mp4");
    await page.goto(f.base + "?agent=" + f.agent.id);
    const card = (name: string) => page.locator(".room-chat-stream .room-message-file", { hasText: name }).first();
    const panel = page.getByRole("complementary", { name: "文件" });
    await see(card("return.mp4")).toBeVisible();
    await card("report.html").click();
    await see(panel.locator("pre")).toContainText("<script>");
    expect(await page.evaluate(() => Object.hasOwn(window, "foreign"))).toBe(false);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      panel.getByRole("button", { name: "下载", exact: true }).click(),
    ]);
    expect(await hash(await download.path())).toBe(await hash(files[1].path));
    // The macOS wrapper receives an explicit opt-in for this Blob only. Ordinary Web downloads stay unchanged.
    await page.evaluate(() => {
      Object.defineProperty(window, "webkit", {
        value: {
          messageHandlers: {
            mauNative: {
              postMessage: (message: unknown) => {
                (window as any).opened = message;
              },
            },
          },
        },
      });
    });
    await card("preview.webm").click();
    await see(panel.locator("video")).toHaveJSProperty("videoWidth", 300);
    if (process.env.PARTNER_SHOT) await page.screenshot({ path: process.env.PARTNER_SHOT });
    const [opened] = await Promise.all([
      page.waitForEvent("download"),
      panel.getByRole("button", { name: "在本机打开", exact: true }).click(),
    ]);
    expect(await page.evaluate(() => (window as any).opened)).toMatchObject({
      action: "openDownload",
      url: expect.stringMatching(/^blob:/),
    });
    expect(await hash(await opened.path())).toBe(await hash(files[2].path));
    const [upload] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/web/attachments") && r.request().method() === "POST", {
        timeout: 90000,
      }),
      page.locator("input[type=file]").setInputFiles(source),
    ]);
    expect(upload.status()).toBe(201);
    expect(upload.request().headers()["x-sha256"]).toBe(sha);
    await page.goto(f.base + "?agent=" + id);
    await see(card("clip.mp4")).toBeVisible();
    await see(card("notes.txt")).toBeVisible();
    await see(card("return.mp4")).toBeVisible();
    expect(JSON.stringify([turns[1].input, turns[1].toolOutput, reply.display, reply.text])).not.toContain("window.foreign");
    if (guarded) {
      expect((await readFile(audit, "utf8")).trim().split("\n")).toEqual(
        expect.arrayContaining([
          "message preflight",
          "message dispatch",
          "preflight true",
          "preflight false",
          "dispatch false",
        ]),
      );
    } else {
      await expect(readFile(audit)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
  240000,
);
