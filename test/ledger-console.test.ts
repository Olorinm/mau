import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium, expect as see, type Locator } from "@playwright/test";
import { ManagedService } from "@agent-router/server";
import { mauFixture } from "./fixtures/mau.js";

// Browser acceptance of the ledger console's phase 4 features (agent-router ADR 0005 section 16) against the built
// console and the local Router build: controls (the "/new" and "/clear" commands, a Router card answered by its button,
// purge with a typed name) and attachments (16.5). Released Routers before phase 4 skip them.
const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it.skipIf(!built)("starts a new chat, answers a card and purges the history from the ledger console", async (context) => {
  const f = await mauFixture(cleanup, { webRoot }, {});
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");

  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const browser = await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 },
    extraHTTPHeaders: f.edgeHeaders() });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(f.base);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  // Picking a command only fills the composer. A separate submission runs it.
  await see(page.getByRole("button", { name: "新对话", exact: true })).toHaveCount(0);
  const composer = page.getByRole("textbox", { name: "发送消息…" });
  await composer.fill("/");
  const commands = page.getByRole("listbox", { name: "斜杠命令" });
  await see(commands.getByRole("option").locator("strong")).toHaveText(["new", "thread", "clear"]);
  await see(commands).toBeInViewport({ ratio: 1 });
  await commands.getByRole("option").first().click({ trial: true });
  await composer.press("Escape");
  await see(commands).toBeHidden();
  await composer.fill("");
  await composer.fill("/");
  await see(commands).toBeInViewport({ ratio: 1 });
  const prefix = page.locator(".rooms-command-prefix");
  await composer.press("Enter");
  await see(prefix).toHaveText("new");
  await see(commands).toBeHidden();
  await see(composer).toBeFocused();
  await see(page.locator(".mau-chat-divider[data-kind='window']")).toHaveCount(0);
  await composer.press("Backspace");
  await see(prefix).toHaveCount(0);
  await composer.fill("/ne");
  await see(commands.getByRole("option")).toHaveAccessibleName("/new");
  await composer.press("Enter");
  await see(prefix).toHaveText("new");
  await see(page.locator(".mau-chat-divider[data-kind='window']")).toHaveCount(0);
  await composer.press("Enter");
  await see(prefix).toHaveCount(0);
  await see(composer).toHaveValue("");
  await see(page.locator(".mau-chat-divider[data-kind='window']")).toHaveText("新对话");

  // An unknown turn's Router card (ADR 6.2.4), written into the agent ledger as the Host worker would.
  const runtime = await f.service.runtime(f.agent.id);
  const db = (runtime.store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  const session = db.prepare("SELECT session_key, window, last_seq FROM ledger_sessions WHERE kind='owner_main'").get() as { session_key: string; window: number; last_seq: number };
  const now = Date.now(), seq = Number(session.last_seq) + 1, cardId = "cd_console_retry", turnId = "t-console";
  const card = { cardId, agentId: f.agent.id, turnId, claimId: "claim-console", callId: `router-retry:${turnId}`, kind: "question", source: "router",
    text: "这一轮执行中断，结果无法确认。要重新执行吗？", choices: [{ choiceId: "0", label: "重新执行" }, { choiceId: "1", label: "不用了" },
      ...Array.from({ length: 10 }, (_, i) => ({ choiceId: String(i + 2), label: "选项 " + (i + 3) }))], freeText: true, deadlineAt: null };
  db.prepare("INSERT INTO ledger_turns(turn_id,session_key,window,admission,state,created_at) VALUES(?,?,?,'owner','unknown',?)").run(turnId, session.session_key, session.window, now);
  db.prepare(`INSERT INTO ledger_events(session_key,seq,event_id,window,kind,role,sender_type,sender_id,turn_id,idempotency_key,created_at,body)
    VALUES(?,?,?,?,'card','assistant','system','router',?,?,?,?)`).run(session.session_key, seq, "ev_console_card", session.window, turnId, `card:${cardId}`, now, JSON.stringify({ card }));
  db.prepare(`INSERT INTO ledger_cards(card_id,call_id,run_id,claim_id,turn_id,session_key,event_id,kind,status,updated_at,source)
    VALUES(?,?,?,?,?,?,?,'question','pending',?,'router')`).run(cardId, card.callId, "router:claim-console", card.claimId, turnId, session.session_key, "ev_console_card", now);
  for (const [choice, action] of [["0", "retry"], ["1", "skip"]]) db.prepare("INSERT INTO ledger_card_tokens(token,card_id,choice_id,result) VALUES(?,?,?,?)")
    .run(`tok-${choice}`, cardId, choice, JSON.stringify({ action }));
  db.prepare("UPDATE ledger_sessions SET last_seq=? WHERE session_key=?").run(seq, session.session_key);
  await page.reload();
  await page.getByRole("button", { name: "对话", exact: true }).click();
  const shown = page.locator(`.mau-ledger-card[data-card-id="${cardId}"]`);
  const docked = page.locator(`.thread-question-docked [data-card-id="${cardId}"]`);
  await see(shown).toContainText("要重新执行吗");
  await see(docked).toContainText("要重新执行吗");
  await page.setViewportSize({ width: 390, height: 550 });
  const options = docked.locator(".thread-question-options");
  expect(await options.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await see(composer).toBeInViewport();
  const submit = docked.getByRole("button", { name: "提交" });
  await see(submit).toBeInViewport({ ratio: 1 });
  await options.getByRole("button").last().scrollIntoViewIfNeeded();
  await see(submit).toBeInViewport({ ratio: 1 });

  const attempts: unknown[] = [];
  const answerRoute = `**/cards/${cardId}/answer`;
  await page.route(answerRoute, route => {
    attempts.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  const draft = docked.getByRole("textbox");
  // A write-in matching a choice ID must still be submitted as text, even on retry.
  await draft.fill("0");
  await submit.click();
  await see(docked.getByRole("alert")).toBeVisible();
  await see(draft).toHaveValue("0");
  expect(attempts[0]).toMatchObject({ text: "0" });
  expect(attempts[0]).not.toHaveProperty("choiceId");
  await docked.getByRole("button", { name: "重试" }).click();
  await see.poll(() => attempts.length).toBe(2);
  expect(attempts[1]).toEqual(attempts[0]);
  await page.unroute(answerRoute);
  await docked.getByRole("button", { name: "不用了" }).click();
  await see(docked).toHaveCount(0);
  await see(shown).toHaveAttribute("data-card-status", "answered");
  await see(shown).toContainText("已回答");
  expect(db.prepare("SELECT status, answer_surface FROM ledger_cards WHERE card_id=?").get(cardId)).toMatchObject({ status: "answered", answer_surface: "web" });

  await composer.fill("/clear");
  await page.getByRole("option", { name: /\/clear/ }).click();
  const purge = page.getByRole("dialog", { name: "清空聊天记录？" });
  await see(prefix).toHaveText("clear");
  await see(purge).toBeHidden();
  await composer.press("Enter");
  await see(purge).toContainText("伙伴已经写入的记忆不会被删除");
  await see(purge.getByRole("button", { name: "永久清空" })).toBeDisabled();
  await purge.getByRole("textbox").fill("helper");
  await purge.getByRole("button", { name: "永久清空" }).click();
  await see(purge).toBeHidden();
  await see(shown).toBeHidden();
  // The purged chat restarts with its new window only.
  await see.poll(async () => (await (await fetch(f.base + `/_agent-router/v1/web/chats/${encodeURIComponent("dm:" + f.agent.id)}/events`,
    { headers: f.edgeHeaders() })).json() as { events: Array<{ kind: string }> }).events.map((event) => event.kind)).toEqual(["window"]);
  await see(page.locator(".mau-chat-divider[data-kind='window']")).toHaveCount(1);
  expect(Number((db.prepare("SELECT generation FROM ledger_sessions WHERE session_key=?").get(session.session_key) as { generation: number }).generation)).toBe(2);
  expect(errors).toEqual([]);
}, 60_000);

// A 2×2 RGB PNG, so the inline image has real dimensions.
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]), out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), 8 + data.length); return out;
};
const header = Buffer.alloc(13); header.writeUInt32BE(2, 0); header.writeUInt32BE(2, 4); header[8] = 8; header[9] = 2;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
  chunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]))), chunk("IEND", Buffer.alloc(0))]);

it.skipIf(!built)("with a local login uploads attachments and opens saved images and files using the session", async (context) => {
  const runs = new Map<string, Record<string, unknown>>(), media: unknown[][] = [];
  const host = (url: URL, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = url.pathname;
    if (path.endsWith("/runs") && method === "POST") {
      const body = JSON.parse(String(init?.body)), id = `run-${runs.size + 1}`;
      media.push(Array.isArray(body.attachments) ? body.attachments : []);
      const run = { id, sessionId: body.sessionId, runtimeId: body.runtimeId, status: "completed", answer: `收到-${runs.size + 1}` };
      runs.set(id, run); return Response.json(run);
    }
    if (path.endsWith("/events")) return Response.json({ events: [], cursor: 0, hasMore: false, historyTruncated: false, liveGap: false });
    if (path.endsWith("/calls")) return Response.json({ calls: [] });
    const run = /\/runs\/(run-\d+)$/.exec(path)?.[1];
    if (run && runs.has(run)) return Response.json(runs.get(run));
    return Response.json({ error: "fixture_unknown_path" }, { status: 404 });
  };
  const f = await mauFixture(cleanup, { webRoot, host, hostCapabilities: { runIdempotency: true } }, { edgeIdentity: undefined });
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");

  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await (await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 } })).newPage();
  // This fixture accepts the stored token "alice". Only requests made by the local console can carry it.
  await page.addInitScript(() => sessionStorage.setItem("mau.localToken", "alice"));
  const errors: string[] = [], violations: string[] = [];
  const imageReads: Array<{ url: string; status: number; bearer: boolean }> = [];
  page.on("response", response => {
    if (response.request().method() === "GET" && new URL(response.url()).pathname.startsWith("/_agent-router/v1/web/attachments/"))
      imageReads.push({ url: response.url(), status: response.status(), bearer: response.request().headers().authorization === "Bearer alice" });
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) violations.push(message.text()); });
  const uploads: Array<Record<string, string>> = [];
  page.on("request", (request) => { if (request.method() === "POST" && new URL(request.url()).pathname === "/_agent-router/v1/web/attachments") uploads.push(request.headers()); });
  await page.goto(f.base);
  page.setDefaultTimeout(10_000);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  const composer = page.getByPlaceholder("发送消息…");
  await see(composer).toBeEnabled();

  // The attach button's file input (shared composer), then a paste of a text file into the composer.
  await page.locator("input[type=file]").setInputFiles([{ name: "图.png", mimeType: "image/png", buffer: png }]);
  await composer.focus();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["备忘"], "notes.txt", { type: "text/plain" }));
    document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  // Both uploaded: the composer chips show their size instead of the progress.
  const drafts = page.locator(".room-composer");
  await see(drafts.getByText(/notes\.txt\s*6 B/)).toBeVisible();
  await see(drafts.getByText(/上传中/)).toHaveCount(0);
  expect(await drafts.locator('[data-kind="image"]').boundingBox()).toMatchObject({ width: 54, height: 54 });
  expect(uploads.map((headers) => [headers["content-type"], headers["x-file-name"]])).toEqual([
    ["image/png", "UTF-8''%E5%9B%BE.png"], ["text/plain", "UTF-8''notes.txt"]]);
  expect(uploads.every((headers) => /^[0-9a-f]{64}$/.test(headers["x-sha256"] ?? ""))).toBe(true);

  await composer.fill("看附件");
  // A grid can center an icon in its own track while default button padding pushes it off center.
  const actions = drafts.locator(".opengrove-attachment-remove, .opengrove-send");
  await see(actions).toHaveCount(3);
  const checkIcon = async (action: Locator) => {
    const box = (await action.boundingBox())!, icon = (await action.locator("svg").boundingBox())!;
    expect(icon.x + icon.width / 2).toBeCloseTo(box.x + box.width / 2, 1);
    expect(icon.y + icon.height / 2).toBeCloseTo(box.y + box.height / 2, 1);
  };
  for (const action of await actions.all()) await checkIcon(action);
  await checkIcon(page.locator(".mau-roster h3 button").first());
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  // The stored message renders the authenticated image inline and
  // the file as a card with its kind, above the text.
  const image = page.locator(".mau-attachment-image img[alt='图.png']").first();
  await see(image).toBeVisible();
  await see.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2);
  expect(await image.locator("..").boundingBox()).toMatchObject({ width: 80, height: 80 });
  await see(image).toHaveCSS("object-fit", "cover");
  const thumbnail = await image.getAttribute("src");
  expect(thumbnail).toMatch(/^blob:/);
  expect(imageReads).toEqual([{ url: expect.stringMatching(/\/attachments\/at_[A-Z0-9]+$/), status: 200, bearer: true }]);
  expect((await fetch(imageReads[0]!.url)).status).toBe(401);
  await image.click();
  const preview = page.getByRole("dialog", { name: "图.png" });
  await see(preview.locator("img")).toHaveAttribute("src", thumbnail!);
  await see(preview.locator("img")).toHaveCSS("object-fit", "contain");
  await see.poll(() => preview.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2);
  await page.keyboard.press("Escape");
  await see(preview).toHaveCount(0);
  expect(imageReads).toHaveLength(1);
  const chip = page.locator(".room-chat-stream .room-message-file", { hasText: "notes.txt" }).first();
  await see(chip).toHaveText(/notes\.txt\s*文本 · 6 B/);
  await see(chip).toHaveAttribute("title", "查看 notes.txt");
  const sent = page.locator(".room-chat-message.from-user", { has: page.locator(".room-message-file", { hasText: "notes.txt" }) }).first();
  expect(await sent.evaluate((element) => {
    const card = element.querySelector(".mau-attachments")!, bubble = element.querySelector(".room-chat-bubble")!;
    return card.getBoundingClientRect().bottom <= bubble.getBoundingClientRect().top;
  })).toBe(true);
  await see(page.locator(".room-chat-stream").getByText("收到-1").first()).toBeVisible();
  expect(media[0]).toMatchObject([{ name: "图.png", mediaType: "image/png" }, { name: "notes.txt", mediaType: "text/plain" }]);
  // The file card opens the file beside the conversation; its text is read there and "下载" saves the bytes.
  await chip.click();
  const fileView = page.getByRole("complementary", { name: "文件" });
  await see(fileView.locator(".mau-side-head strong")).toHaveText("notes.txt");
  await see(fileView.locator(".mau-side-text")).toHaveText("备忘");
  await checkIcon(fileView.locator(".mau-side-close"));
  await see(fileView.locator(".mau-side-close")).toHaveCSS("height", "32px");
  await see(fileView.getByRole("button", { name: "下载" })).toHaveCSS("height", "32px");
  const [download] = await Promise.all([page.waitForEvent("download"), fileView.getByRole("button", { name: "下载", exact: true }).click()]);
  expect(download.suggestedFilename()).toBe("notes.txt");
  await fileView.getByRole("button", { name: "关闭", exact: true }).click();
  await see(fileView).toHaveCount(0);
  // Composer cleared after the send.
  await see(drafts.getByText(/notes\.txt\s*6 B/)).toHaveCount(0);

  // Drag and drop onto the conversation: a file over the advertised 256 MiB limit fails without an upload request.
  const before = uploads.length;
  await page.evaluate(() => {
    const target = document.querySelector(".mau-dropzone .room-chat-stream") ?? document.querySelector(".mau-dropzone *")!, data = new DataTransfer();
    data.items.add(new File(Array(257).fill(new Blob([new Uint8Array(1024 ** 2)])), "huge.bin", { type: "application/octet-stream" }));
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await see(page.getByRole("alert").getByText(/huge\.bin：文件超过 256 MiB/)).toBeVisible();
  expect(uploads.length).toBe(before);
  await page.getByRole("alert").getByRole("button", { name: "移除", exact: true }).click();
  await see(page.getByText(/huge\.bin/)).toHaveCount(0);
  // A new page has no composer File or object URL. Reopening the saved attachment must still work.
  await page.reload();
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  await see.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2);
  expect(await image.getAttribute("src")).not.toBe(thumbnail);
  expect(imageReads.every(read => read.status === 200 && read.bearer)).toBe(true);
  expect(errors).toEqual([]);
  expect(violations).toEqual([]);
}, 60_000);

// Edge login needs a Router with `authenticateRequest` (agent-router ADR 0005 18.2); the pinned release skips.
const edgeRouter = typeof (ManagedService.prototype as { authenticateRequest?: unknown }).authenticateRequest === "function";
it.skipIf(!built || !edgeRouter)("with an edge login uploads without a bearer and shows inline images from their same-origin URL", async (context) => {
  const runs = new Map<string, Record<string, unknown>>();
  const host = (url: URL, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = url.pathname;
    if (path.endsWith("/runs") && method === "POST") {
      const body = JSON.parse(String(init?.body)), id = `run-${runs.size + 1}`;
      const run = { id, sessionId: body.sessionId, runtimeId: body.runtimeId, status: "completed", answer: `收到-${runs.size + 1}` };
      runs.set(id, run); return Response.json(run);
    }
    if (path.endsWith("/events")) return Response.json({ events: [], cursor: 0, hasMore: false, historyTruncated: false, liveGap: false });
    if (path.endsWith("/calls")) return Response.json({ calls: [] });
    const run = /\/runs\/(run-\d+)$/.exec(path)?.[1];
    if (run && runs.has(run)) return Response.json(runs.get(run));
    return Response.json({ error: "fixture_unknown_path" }, { status: 404 });
  };
  const f = await mauFixture(cleanup, { webRoot, host, hostCapabilities: { runIdempotency: true } }, {});
  const jwt = f.access.jwt();
  const me = await (await fetch(f.base + "/_agent-router/v1/web/me", { headers: { "cf-access-jwt-assertion": jwt } })).json() as { auth?: { via?: string } };
  expect(me.auth?.via).toBe("edge");
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");

  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  // Cloudflare adds the JWT to every request behind Access; the console itself sends no token.
  const browser = await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 },
    extraHTTPHeaders: { "cf-access-jwt-assertion": jwt } });
  const page = await browser.newPage();
  const errors: string[] = [], authorization: string[] = [], uploads: number[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { const value = request.headers()["authorization"]; if (value) authorization.push(value); });
  page.on("response", (response) => { if (response.request().method() === "POST" && new URL(response.url()).pathname === "/_agent-router/v1/web/attachments") uploads.push(response.status()); });
  await page.goto(f.base);
  page.setDefaultTimeout(10_000);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  const composer = page.getByPlaceholder("发送消息…");
  await see(composer).toBeEnabled();
  // A text/plain upload passes Router's edge CSRF guard because it carries X-File-Name (ADR 0005 attachments note 13).
  await page.locator("input[type=file]").setInputFiles([{ name: "图.png", mimeType: "image/png", buffer: png },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("备忘") }]);
  await see(page.locator(".room-composer").getByText(/notes\.txt\s*6 B/)).toBeVisible();
  expect(uploads).toEqual([201, 201]);
  await composer.fill("边缘登录的附件");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const image = page.locator(".mau-attachment-image img[alt='图.png']").first();
  await see(image).toBeVisible();
  await see.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2);
  expect(await image.getAttribute("src")).toMatch(/^\/_agent-router\/v1\/web\/attachments\/at_/);
  expect(authorization).toEqual([]);
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("while a reply runs, the send button stops it and text sent goes into the running turn", async (context) => {
  const runs = new Map<string, Record<string, unknown>>(), steered: string[] = [], started: string[] = [];
  const host = (url: URL, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = url.pathname;
    if (path.endsWith("/runs") && method === "POST") {
      const body = JSON.parse(String(init?.body)), id = `run-${runs.size + 1}`;
      started.push(String(body.input));
      const run = { id, sessionId: body.sessionId, runtimeId: body.runtimeId, status: "running", answer: "" };
      runs.set(id, run); return Response.json(run);
    }
    if (path.endsWith("/runs/by-request")) return Response.json({ run: null });
    if (path.endsWith("/events")) return Response.json({ events: [], cursor: 0, hasMore: false, historyTruncated: false, liveGap: false });
    if (path.endsWith("/calls")) return Response.json({ calls: [] });
    if (path.endsWith("/steer")) { steered.push(String(JSON.parse(String(init?.body)).input)); return Response.json({}); }
    const cancel = /\/runs\/(run-\d+)\/cancel$/.exec(path)?.[1];
    if (cancel && runs.has(cancel)) { runs.get(cancel)!.status = "cancelled"; return Response.json({ cancellationRequested: true }); }
    const run = /\/runs\/(run-\d+)$/.exec(path)?.[1];
    if (run && runs.has(run)) return Response.json(runs.get(run));
    return Response.json({ error: "fixture_unknown_path" }, { status: 404 });
  };
  const f = await mauFixture(cleanup, { webRoot, host, hostCapabilities: { runIdempotency: true } }, {});
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");

  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await (await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 },
    extraHTTPHeaders: f.edgeHeaders() })).newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(f.base);
  page.setDefaultTimeout(10_000);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  const composer = page.getByPlaceholder("发送消息…");
  await composer.fill("查一下天气");
  await composer.press("Enter");
  await see.poll(() => started.length).toBe(1);

  // Running: an empty draft shows stop; there is no separate "补充" control.
  const stop = page.getByRole("button", { name: "停止运行", exact: true });
  await see(stop).toBeVisible();
  await see(page.getByRole("button", { name: "补充", exact: true })).toHaveCount(0);
  await composer.fill("顺便看看明天");
  await see(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await composer.press("Enter");
  // The text joined the running turn (no second run) and shows as the owner's own message.
  await see.poll(() => steered).toEqual(["顺便看看明天"]);
  expect(started).toHaveLength(1);
  await see(page.locator(".room-chat-message.from-user", { hasText: "顺便看看明天" })).toBeVisible();
  await see(page.getByText("补充：")).toHaveCount(0);

  await stop.click();
  await see.poll(() => runs.get("run-1")?.status).toBe("cancelled");
  await see(page.getByRole("button", { name: "发送消息", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("a running reply keeps one working line below its content and never blanks when it finishes", async (context) => {
  let run: Record<string, unknown> | undefined;
  const events: Array<{ sequence: number; event: Record<string, unknown> }> = [];
  const emit = (event: Record<string, unknown>) => events.push({ sequence: events.length + 1, event: { runId: "run-1", ...event } });
  const note = (method: string, params: Record<string, unknown>) =>
    emit({ type: "native.notification", threadId: "th", notification: { method, params: { threadId: "th", ...params } } });
  const host = (url: URL, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = url.pathname;
    if (path.endsWith("/runs") && method === "POST") {
      const body = JSON.parse(String(init?.body));
      run = { id: "run-1", sessionId: body.sessionId, runtimeId: body.runtimeId, status: "running", answer: "" };
      return Response.json(run);
    }
    if (path.endsWith("/runs/by-request")) return Response.json({ run: null });
    if (path.endsWith("/events")) {
      const after = Number(url.searchParams.get("after") ?? 0);
      return Response.json({ events: events.filter((item) => item.sequence > after), cursor: events.length, hasMore: false, historyTruncated: false, liveGap: false });
    }
    if (path.endsWith("/calls")) return Response.json({ calls: [] });
    if (/\/runs\/run-1$/.test(path)) return Response.json(run);
    return Response.json({ error: "fixture_unknown_path" }, { status: 404 });
  };
  const f = await mauFixture(cleanup, { webRoot, host, hostCapabilities: { runIdempotency: true } }, {});
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");

  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await (await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 },
    extraHTTPHeaders: f.edgeHeaders() })).newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(f.base);
  page.setDefaultTimeout(10_000);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  // Every change to the reply, as (working line position, text) states.
  await page.evaluate(() => {
    const w = window as unknown as { states: string[] }; w.states = [];
    new MutationObserver(() => {
      const reply = [...document.querySelectorAll(".room-chat-message.from-agent")].at(-1);
      if (!reply) return;
      const stack = reply.querySelector(".room-chat-agent-stack"), last = stack?.lastElementChild;
      const thinking = reply.querySelector(".room-chat-thinking-row");
      const state = `${thinking ? last === thinking ? "working-last" : "working-elsewhere" : "idle"}|${reply.querySelector(".room-chat-bubble")?.textContent ?? ""}|${reply.textContent}`;
      if (w.states.at(-1) !== state) w.states.push(state);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.getByPlaceholder("发送消息…").fill("看看我连了哪些应用");
  await page.getByPlaceholder("发送消息…").press("Enter");
  await see.poll(() => !!run).toBe(true);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1300));
  note("item/started", { item: { type: "agentMessage", id: "m1", phase: "commentary", text: "" } });
  note("item/completed", { item: { type: "agentMessage", id: "m1", phase: "commentary", text: "我先查一下。" } });
  const tool = { type: "dynamicToolCall", id: "exec-1", namespace: null, tool: "connected_apps", arguments: { action: "tools" } };
  emit({ type: "native.tool", callId: "exec-1", tool: "connected_apps", phase: "started", native: { ...tool, status: "inProgress" } });
  await settle();
  // Mid-run with a process row: the active process summary itself carries the live state without a duplicate thinking row below it.
  const activeProcess = page.locator(".room-chat-message.from-agent").last().locator(".room-chat-agent-stack > :last-child");
  await see(activeProcess).toHaveClass(/og-disclosure--room-run/);
  await see(activeProcess).toHaveAttribute("data-active", "true");
  await see(page.locator(".room-chat-message.from-agent").last().locator(".room-chat-thinking-row")).toHaveCount(0);
  emit({ type: "native.tool", callId: "exec-1", tool: "connected_apps", phase: "finished",
    native: { ...tool, status: "completed", contentItems: [{ type: "inputText", text: JSON.stringify({ status: "completed", tools: [{ name: "gmail" }] }) }] } });
  note("item/started", { item: { type: "agentMessage", id: "m2", phase: "final_answer", text: "" } });
  note("item/agentMessage/delta", { itemId: "m2", delta: "你连了 Gmail。" });
  emit({ type: "assistant.delta", text: "你连了 Gmail。", transient: true });
  await settle();
  run!.status = "completed"; run!.answer = "你连了 Gmail。";
  note("item/completed", { item: { type: "agentMessage", id: "m2", phase: "final_answer", text: "你连了 Gmail。" } });
  note("turn/completed", { turn: { id: "t", status: "completed" } });
  const reply = page.locator(".room-chat-message.from-agent").last();
  await see(reply.locator(".room-chat-bubble")).toHaveText("你连了 Gmail。");
  await see(reply.getByText("正在执行")).toHaveCount(0);
  await settle();

  const states = await page.evaluate(() => (window as unknown as { states: string[] }).states);
  // The working line was always the last thing in the reply, with or without process and text.
  expect(states.filter((state) => state.startsWith("working-elsewhere"))).toEqual([]);
  // No separate loading texts, and once the answer showed it never went away.
  expect(states.filter((state) => /等待执行|正在读取执行过程|正在启动/.test(state))).toEqual([]);
  const first = states.findIndex((state) => state.split("|")[1] === "你连了 Gmail。");
  expect(first).toBeGreaterThanOrEqual(0);
  expect(states.slice(first).filter((state) => state.split("|")[1] !== "你连了 Gmail。")).toEqual([]);

  // Unknown product tools expose a compact title without the request or reply JSON.
  await reply.locator(".og-disclosure-toggle").click();
  const row = reply.locator(".thread-activity-row", { hasText: "connected_apps" });
  await see(row.first()).toBeVisible();
  await see(row.locator(".thread-activity-row-detail")).toHaveCount(0);
  await see(row).not.toContainText('"action"');
  await see(reply.locator("pre.thread-activity-row-full-detail")).toHaveCount(0);
  expect(errors).toEqual([]);
}, 60_000);
