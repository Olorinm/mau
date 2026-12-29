import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { chromium, expect as see, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { partnersFixture } from "./fixtures/partners.js";
import { mauFixture } from "./fixtures/mau.js";
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));

const web = "/_agent-router/v1/web";
type FakeTurn = { state: string; runs: Array<{ claimId: string; runId: string | null; phase: string; toolCount?: number }> };
/**
 * Router's owner ledger (agent-router ADR 0005 section 8) for one DM, answered by Playwright: the chat's history and
 * its turns are scripted by the test, while the runs behind them are read through Router's run routes as usual.
 * The partner list still comes from the real Mau fixture.
 */
async function fakeLedger(page: Page, agentId: string, turnOf: (turnId: string) => FakeTurn | Promise<FakeTurn>, unreadChat?: string) {
  const chatId = "dm:" + agentId, events: any[] = [];
  const owner = { type: "person", id: "prs_owner", name: "Alice" }, agent = { type: "agent", id: agentId, name: "helper" };
  let socket: WebSocketRoute | undefined;
  const append = (body: Record<string, unknown>, sender: unknown) => {
    const event = { chatId, seq: events.length + 1, generation: 1, eventId: "ev_" + (events.length + 1), at: new Date().toISOString(), sender, ...body };
    events.push(event);
    socket?.send(JSON.stringify({ type: "event", event: "chat.event", data: event }));
    return event;
  };
  const summary = () => ({ chatId, kind: "dm", title: "helper", agentIds: [agentId], readOnly: false, lastSeq: events.length, generation: 1,
    readSeq: events.length, unread: 0, lastEvent: null, activeTurns: 0, pendingCards: 0, updatedAt: new Date().toISOString() });
  await page.route(`**${web}/**`, async (route) => {
    const request = route.request(), path = decodeURIComponent(new URL(request.url()).pathname.slice(web.length));
    const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
    if (path === "/me") return json({ person: owner, ownerId: "owner", identities: [], limits: { features: { history: true, send: true } } });
    if (path === "/socket-tickets") return json({ ticket: "t1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (path === "/chats") return json({ data: [summary(), ...(unreadChat ? [{
      ...summary(), chatId: unreadChat, kind: "observed", unread: 1, lastSeq: 1, readSeq: 0,
    }] : [])], next: null });
    if (path === "/chats/dm" || path === "/chats/" + chatId) return json(summary());
    if (path === "/chats/" + chatId + "/events")
      return json({ chatId, generation: 1, lastSeq: events.length, mode: "page", events, olderCursor: null, newerCursor: null, inflight: [] });
    if (path.startsWith("/chats/" + chatId + "/turns/")) {
      const turnId = path.split("/").at(-1)!;
      const input = events.find((event) => event.kind === "turn" && event.turnId === turnId);
      return json({ turnId, chatId, agentId, admission: "owner", inputEventIds: input?.inputEventIds ?? [], finalEventId: null, cardIds: [], ...await turnOf(turnId) });
    }
    if (path.endsWith("/read")) return json({ readSeq: request.postDataJSON().seq, unread: 0 });
    return json({ error: "unexpected_fixture_request" }, 501);
  });
  await page.routeWebSocket(/\/_agent-router\/v1\/web\/socket/, (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      if (raw === "ping") return ws.send("pong");
      const request = JSON.parse(String(raw));
      ws.send(JSON.stringify({ type: "res", id: request.id, ok: true, result: { chats: (request.params.chats ?? []).map((chat: any) => ({ ...chat, mode: "live", lastSeq: events.length, generation: 1 })), errors: [] } }));
    });
    ws.send(JSON.stringify({ type: "event", event: "hello", data: { socketId: "so_1", epoch: "ep_1", heartbeatMs: 30_000, limits: {} } }));
  });
  return {
    chatId,
    /** The owner's message and the turn it started. */
    ask(turnId: string, text: string, state: string, from?: string) {
      const partner = from && { id: "sender", name: from };
      const question = append({ kind: "message", role: "user", text, channel: { kind: "web" },
        ...(partner ? { origin: "delegation", display: { partnerMessage: { id: turnId, intent: "ask", from: partner, text } } } : {}) },
        partner ? { type: "agent", ...partner } : owner);
      append({ kind: "turn", turnId, agentId, state, inputEventIds: [question.eventId] }, { type: "system", id: "router", name: "Router" });
    },
    /** A reply of the partner: inside a turn, or on its own (`turnId` undefined). */
    reply(turnId: string | undefined, text: string, final = true, segments?: { id: string; text: string }[]) {
      append({ kind: "message", role: "assistant", text, ...(segments ? { segments } : {}), ...(turnId ? { turnId, ...(final ? { final: true } : {}) } : {}) }, agent);
    },
    /** A turn's state change. */
    turn(turnId: string, state: string) {
      append({ kind: "turn", turnId, agentId, state, inputEventIds: [] }, { type: "system", id: "router", name: "Router" });
    },
  };
}
/** The console opens from the Access session (the page's context carries the edge header); there is no sign-in step. */
const signIn = async (page: Page, base: string) => { await page.goto(base); };

it.skipIf(!existsSync(webRoot + "index.html"))("shows tool events and streamed text, restores approvals on refresh, submits native decisions once, answers questions, stops and retains expanded detail through final reply delivery", async () => {
  type Event = { sequence: number; event: Record<string, unknown> };
  type Call = { id: string; runId: string; kind: string; name: string; input: unknown; status: string; deadlineAt: string; result?: unknown };
  let run: { id: string; sessionId: string; runtimeId: string; status: string; answer: string } | undefined;
  const byRequest = new Map<string, { body: string; run: NonNullable<typeof run> }>();
  const events: Event[] = [], calls: Call[] = [], decisions: unknown[] = [];
  let starts = 0;
  const emit = (event: Record<string, unknown>) => events.push({ sequence: events.length + 1, event: { runId: run!.id, ...event } });
  const f = await mauFixture(cleanup, { webRoot, hostCapabilities: { runIdempotency: true }, host: (url, init) => {
    const method = init?.method ?? "GET", path = url.pathname;
    if (path.endsWith("/runs") && method === "POST") {
      const input = JSON.parse(String(init?.body)); expect(input.requestKey).toEqual(expect.any(String));
      const key = JSON.stringify([input.runtimeId, input.requestKey]), body = JSON.stringify(input), prior = byRequest.get(key);
      if (prior) return prior.body === body ? Response.json(prior.run) : Response.json({ error: "run_request_conflict" }, { status: 409 });
      starts++; events.length = 0; calls.length = 0;
      run = { id: "run-" + starts, sessionId: input.sessionId, runtimeId: input.runtimeId, status: "running", answer: "" };
      byRequest.set(key, { body, run });
      emit({ type: "native.tool", callId: "cmd-1", phase: "started", native: { type: "commandExecution", command: "pwd" } });
      if (starts === 1) emit({ type: "assistant.delta", text: "第一段" });
      return Response.json(run);
    }
    if (path.endsWith("/runs/by-request") && method === "GET") return Response.json({
      run: byRequest.get(JSON.stringify([url.searchParams.get("runtimeId"), url.searchParams.get("requestKey")]))?.run ?? null,
    });
    if (path.endsWith("/events")) {
      const after = Number(url.searchParams.get("after") ?? 0);
      return Response.json({ events: events.filter((item) => item.sequence > after), cursor: events.length, hasMore: false, historyTruncated: false, liveGap: false });
    }
    if (path.endsWith("/calls")) return Response.json({ calls });
    if (path.endsWith("/result")) {
      const call = calls.find((call) => path.includes("/" + call.id + "/"));
      if (!call || call.status !== "pending") return Response.json({ error: "call_not_pending" }, { status: 409 });
      const body = JSON.parse(String(init?.body)); call.status = "completed"; call.result = body.result; decisions.push(body.result);
      return Response.json({ status: "accepted" });
    }
    if (path.endsWith("/cancel")) { run!.status = "cancelled"; return Response.json({ cancellationRequested: true }); }
    if (/\/runs\/run-\d+$/.test(path)) return Response.json(run);
    return Response.json({ error: "fixture_unknown_path" }, { status: 404 });
  } }, {});
  await f.api(f.path, { profileId: "cloud" }); expect((await f.settled()).state).toBe("ready");
  const instance = await chromium.launch({ headless: true }); cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  page.setDefaultTimeout(8000);
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page, f.base);
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  const composer = page.getByPlaceholder("发送消息…"); await see(composer).toBeVisible();
  await composer.fill("测试执行过程"); await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await see(page.locator(".mau-run")).toContainText("第一段", { timeout: 12000 });
  const processToggle = page.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  await page.screenshot({path:"/tmp/mau-candidate-live.png",fullPage:true});
  await see(processToggle).toBeVisible();
  await processToggle.click();
  await see(page.locator(".mau-run")).toContainText("pwd");
  emit({ type: "assistant.delta", text: "，第二段" });
  await see(page.locator(".mau-run")).toContainText("第一段，第二段");
  await see(processToggle).toHaveAttribute("aria-expanded", "true");
  emit({ type: "native.tool", callId: "cmd-1", phase: "finished", native: { type: "commandExecution", command: "pwd", aggregatedOutput: "/workspace", exitCode: 0 } });
  calls.push({ id: "approval", runId: run!.id, kind: "interaction", name: "item/commandExecution/requestApproval", input: { itemId: "cmd-1", command: "pwd", reason: "Approve fixture command" }, status: "pending", deadlineAt: new Date(Date.now() + 60000).toISOString() });
  await see(page.locator(".mau-run")).toHaveAttribute("aria-label", "等待你的回应");
  await page.reload();
  await see(page.locator(".mau-run")).toContainText("第一段，第二段");
  await page.screenshot({path: "/tmp/mau-run-experience.png", fullPage: true});
  // What waits is one card above the composer: Deny and Allow at its bottom right.
  const approval = page.locator('.mau-question-dock .thread-question-card[data-kind="approval"]');
  await see(approval.locator(".pending-card-footer button")).toHaveText(["拒绝", "允许"]);
  const approve = approval.getByRole("button", { name: "允许", exact: true });
  await see(approve).toBeEnabled(); await approve.click();
  await see(approve).toHaveCount(0);
  // The card is hidden when the ledger accepts the decision. Host delivery completes asynchronously.
  await expect.poll(() => decisions.slice()).toEqual([{ decision: "accept" }]);
  expect(starts).toBe(1);
  calls.push({ id: "deny", runId: run!.id, kind: "interaction", name: "item/commandExecution/requestApproval", input: { command: "denied-command" }, status: "pending", deadlineAt: new Date(Date.now() + 60000).toISOString() });
  const deny = approval.filter({hasText: "denied-command"}).getByRole("button", { name: "拒绝", exact: true }); await see(deny).toBeEnabled(); await deny.click();
  await see(deny).toHaveCount(0);
  await expect.poll(() => decisions.slice()).toEqual([{ decision: "accept" }, { decision: "decline" }]);
  await see(page.locator(".mau-run .thread-question-card")).toHaveCount(0);
  await see(page.getByText("card_not_found", { exact: true })).toHaveCount(0);
  calls.push({ id: "question", runId: run!.id, kind: "interaction", name: "item/tool/requestUserInput", input: { questions: [{ id: "destination", question: "选择目录", options: [{ label: "workspace", description: "工作目录" }] }] }, status: "pending", deadlineAt: new Date(Date.now() + 60000).toISOString() });
  const question = page.locator(".thread-question-card"); await see(question).toContainText("选择目录");
  await question.getByText("workspace", { exact: true }).click();
  await see(question.locator(".thread-question-option")).toHaveAttribute("aria-pressed", "true");
  expect(decisions).toHaveLength(2);
  await question.getByRole("button", { name: "提交", exact: true }).click();
  // An answered question is a row of the process: how many were asked, never the question itself.
  if (await processToggle.getAttribute("aria-expanded") === "false") await processToggle.click();
  const summary = page.locator(".mau-run .thread-question-summary");
  const summaryToggle = summary.locator(".og-disclosure-toggle");
  await see(summaryToggle).toHaveText("问了 1 个问题");
  await see(summary.locator(".thread-question-summary-body")).toBeHidden();
  await summaryToggle.click();
  await see(summary.locator(".thread-question-summary-prompt")).toHaveText("选择目录");
  await see(summary.locator(".thread-question-summary-answer")).toHaveText("workspace");
  await summaryToggle.press("Enter");
  await see(summary.locator(".thread-question-summary-body")).toBeHidden();
  await expect.poll(() => decisions.slice()).toEqual([
    { decision: "accept" }, { decision: "decline" }, { answers: { destination: { answers: ["workspace"] } } },
  ]);
  if (await processToggle.getAttribute("aria-expanded") === "false") await processToggle.click();
  // A step is a row of its own: nothing groups a single command, and what it printed opens from the row.
  await see(page.locator(".og-disclosure--exploration:not(.thread-question-summary)")).toHaveCount(0);
  // An answered approval is no card of its own. The step it asked about is that step's row; without one it is a row of the process.
  await see(page.locator('.thread-question-card[data-kind="approval"]')).toHaveCount(0);
  await see(page.locator(".thread-activity-row-title")).toHaveText(["已运行 pwd", "已拒绝 · denied-command"]);
  const detailToggle = page.locator(".thread-activity-row-toggle").first();
  await see(detailToggle).toBeVisible();
  await detailToggle.click();
  await see(page.locator(".mau-run")).toContainText("/workspace");
  // The run and the composer both control this turn. Neither should still offer to stop it after cancellation.
  const runStop = page.locator(".mau-run").getByRole("button", { name: "停止", exact: true });
  await see(runStop).toBeEnabled();
  await page.getByRole("button", { name: "停止运行", exact: true }).click();
  await see(page.locator(".mau-run")).toHaveAttribute("aria-label", "已由你停止", { timeout: 8000 });
  await see(runStop).toHaveCount(0);
  await see(page.getByRole("button", { name: "停止运行", exact: true })).toHaveCount(0);
  await see(page.getByText("正在停止当前任务。", { exact: true })).toHaveCount(0);
  await see(detailToggle).toHaveAttribute("aria-expanded", "true");
  await see(page.locator(".mau-run")).toContainText("/workspace");
  await page.reload();
  await see(page.locator(".mau-run")).toHaveAttribute("aria-label", "已由你停止");
  await see(page.getByText("正在停止当前任务。", { exact: true })).toHaveCount(0);
  expect(starts).toBe(1);
  await composer.fill("自然完成验收"); await page.getByRole("button", {name:"发送消息",exact:true}).click();
  await see(page.locator(".mau-run")).toHaveCount(2);
  const second = page.locator(".mau-run").last();
  await see(second).toHaveAttribute("aria-label","正在执行");
  const expanded = second.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  await expanded.click(); await see(expanded).toHaveAttribute("aria-expanded","true");
  await second.evaluate(element => { (window as unknown as {auditRun:Element}).auditRun = element; });
  emit({type:"native.tool",callId:"cmd-1",phase:"finished",native:{type:"commandExecution",command:"pwd",aggregatedOutput:"/workspace/completed",exitCode:0}});
  run!.status = "completed"; run!.answer = "自然完成回复";
  await see(second).toHaveAttribute("aria-label","已完成");
  await see(second.locator("xpath=ancestor::article")).toHaveAttribute("tabindex","0",{timeout:12000});
  await see(expanded).toHaveAttribute("aria-expanded","true");
  expect(await second.evaluate(element => element === (window as unknown as {auditRun:Element}).auditRun)).toBe(true);
  expect(starts).toBe(2); expect(errors).toEqual([]);
}, 60000);

it.skipIf(!existsSync(webRoot + "index.html"))("retains delivered history while a sleeping Host is unavailable, without polling or flashing loading states", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  let reads = 0;
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: "completed", runs: [{claimId: "old-claim", runId: "old-run", phase: "finished"}] }));
  ledger.ask("old-turn", "历史问题", "running");
  ledger.reply("old-turn", "已经交付的历史回复\n\n4. 第四步\n5. 第五步");
  ledger.turn("old-turn", "completed");
  await page.route("**/communication/runs/**", route => { reads++; return route.fulfill({status: 409, json: {error: "environment_not_ready"}}); });
  await signIn(page, f.base);
  const surface = page.locator(".mau-run");
  await see(surface).toContainText("已经交付的历史回复");
  await see(surface.locator("ol")).toHaveAttribute("start", "4");
  await see(surface).toHaveAttribute("aria-label", "已完成");
  // The collapsed process uses only the ledger, without probing a sleeping Host.
  const toggle = surface.getByRole("button", {name: "执行过程"});
  await see(toggle).toBeVisible();
  await see(surface.getByRole("alert")).toHaveCount(0);
  const initial = reads;
  expect(initial).toBe(0);
  await page.waitForTimeout(3500);
  expect(reads).toBe(initial);
  await toggle.click();
  // One detail/page pair discovers sleep. Exactly one pair retries after the wake.
  await see.poll(() => reads).toBe(4);
  await see(surface.getByRole("button", {name: "重试唤醒"})).toBeVisible();
  await see(surface).toContainText("已经交付的历史回复");
  let resumes = 0;
  await page.route("**/environment/resume", route => { resumes++; return route.fulfill({json:{}}); });
  await page.route("**/environment", route => route.fulfill({status:500, json:{error:"operation_failed"}}), {times:1});
  await surface.getByRole("button", {name: "重试唤醒"}).click();
  await see(surface).toContainText("唤醒伙伴失败");
  expect(reads).toBe(4);
  await surface.getByRole("button", {name: "重试唤醒"}).click();
  await see.poll(() => reads).toBe(6);
  expect(resumes).toBe(2);
  const afterWake = reads;
  await page.waitForTimeout(3500);
  expect(reads).toBe(afterWake);
  await see(surface).not.toContainText("正在读取执行过程");
  await page.screenshot({path: "/tmp/mau-sleeping-history.png", fullPage: true});
}, 20000);

it.skipIf(!existsSync(webRoot + "index.html"))("shows a reply streamed during a running task once, and keeps later unrelated replies", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  let status = "running";
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: status, runs: [{claimId: "live-claim", runId: "live-run", phase: status === "running" ? "running" : "finished"}] }));
  ledger.ask("live-turn", "流式问题", "running");
  // The reply is stored while its turn still runs.
  ledger.reply("live-turn", "流式回复的第一段", false);
  await page.route("**/communication/runs/**", route => route.fulfill({status: 409, json: {error: "environment_not_ready"}}));
  await signIn(page, f.base);
  const stream = page.locator(".room-chat-stream");
  await see(page.locator(".mau-run")).toContainText("流式回复的第一段");
  await page.waitForTimeout(3500);
  await see(stream.getByText("流式回复的第一段", {exact: true})).toHaveCount(1);
  // Once finished, the streamed reply belongs to the turn; a later reply outside the turn stays visible.
  status = "completed";
  ledger.turn("live-turn", "completed");
  ledger.reply(undefined, "子 Agent 稍后的汇报");
  await page.reload();
  await see(stream.getByText("子 Agent 稍后的汇报", {exact: true})).toHaveCount(1);
  await see(stream.getByText("流式回复的第一段", {exact: true})).toHaveCount(1);
  await see(page.locator(".mau-run")).toContainText("流式回复的第一段");
  await see(page.locator(".mau-run")).not.toContainText("子 Agent 稍后的汇报");
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("paints finished history once: no plain-message flash, no loading state, all pages before display, no re-read on return", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const runId = "paged-run";
  let reads = 0;
  // Record anything a user would see flash by while the conversation assembles.
  await page.addInitScript(() => {
    // The ledger console shows the delivered reply as text until its turn is read and then inside the run surface
    // (the Matrix console withheld it until then), so "never outside a run surface" is not asserted; the reply must
    // never be on screen twice.
    const seen = { doubled: false, loading: false, summaries: [] as string[] };
    (window as unknown as { seen: typeof seen }).seen = seen;
    new MutationObserver(() => {
      let shown = 0;
      for (const element of document.querySelectorAll(".room-chat-stream *")) {
        if (element.children.length || !element.textContent?.includes("分页的历史回复")) continue;
        shown++;
      }
      if (shown > 1) seen.doubled = true;
      for (const run of document.querySelectorAll(".mau-run")) {
        if (run.textContent?.includes("正在读取执行过程")) seen.loading = true;
        const summary = run.querySelector(".og-disclosure--room-run > .og-disclosure-row")?.textContent ?? "";
        if (summary && !seen.summaries.includes(summary)) seen.summaries.push(summary);
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const ledger = await fakeLedger(page, f.agent.id, async () => { await new Promise(r => setTimeout(r, 800));
    return { state: "completed", runs: [{claimId: "paged-claim", runId, phase: "finished", toolCount: 2}] }; });
  ledger.ask("paged-turn", "分页问题", "running");
  ledger.reply("paged-turn", "分页的历史回复");
  ledger.turn("paged-turn", "completed");
  const tool = (callId: string, command: string, output: string) => ({ runId, type: "native.tool", callId, phase: "finished",
    native: { type: "commandExecution", command, aggregatedOutput: output, exitCode: 0 } });
  await page.route("**/communication/runs/**", async route => {
    reads++;
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { claimId: "paged-claim", runId,
      run: { id: runId, sessionId: "s", runtimeId: "r", status: "completed", answer: "分页的历史回复" }, calls: [] } });
    if (url.searchParams.get("after") === "0")
      return route.fulfill({ json: { events: [{ sequence: 1, event: tool("one", "echo 第一页", "第一页") }], cursor: 1, hasMore: true, historyTruncated: false, liveGap: false } });
    await new Promise(r => setTimeout(r, 600));
    return route.fulfill({ json: { events: [{ sequence: 2, event: tool("two", "echo 第二页", "第二页") }], cursor: 2, hasMore: false, historyTruncated: false, liveGap: false } });
  });
  await signIn(page, f.base);
  const surface = page.locator(".mau-run");
  await see(surface).toContainText("分页的历史回复");
  await see(surface).toHaveAttribute("aria-label", "已完成");
  expect(reads).toBe(0);
  await surface.getByRole("button", {name: "执行过程 · 2 次工具调用"}).click();
  await see.poll(() => reads).toBe(3);
  await see(surface).toContainText("已运行 2 条命令");
  // The collapsed process row only ever reads as a placeholder or the complete summary.
  expect(await page.evaluate(() => (window as unknown as { seen: unknown }).seen)).toEqual({ doubled: false, loading: false, summaries: ["执行过程 · 2 次工具调用"] });
  const toggle = surface.getByRole("button", {name: "执行过程 · 2 次工具调用"});
  await see(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await toggle.click();
  // The finished run is not read again.
  await page.waitForTimeout(1500);
  expect(reads).toBe(3);
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("keeps plan summaries stable and only animates steps on a live turn", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch();
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 1200 }, extraHTTPHeaders: f.edgeHeaders() });
  const cases = [
    ["completed", "", "◐"],
    ["canceled", "已停止 · ", "⏸"],
    ["failed", "执行未完成 · ", "⏸"],
  ] as const;
  const ledger = await fakeLedger(page, f.agent.id, state => ({
    state, runs: [{ claimId: state, runId: state, phase: state === "running" ? "running" : "finished",
      summary: { durationMs: 10000, plan: { done: 1, total: 5 } } }],
  }));
  for (const state of [...cases.map(([state]) => state), "running"]) {
    ledger.ask(state, "检查计划 " + state, "running");
    if (state !== "running") {
      ledger.reply(state, "已记录 " + state);
      ledger.turn(state, state);
    }
  }
  await page.route("**/communication/runs/**", route => {
    const path = new URL(route.request().url()).pathname;
    const id = path.split("/runs/")[1]!.split("/")[0]!;
    const steps = ["in_progress", "in_progress", "completed", "failed", "pending"].map((status, i) => ({ title: "步骤 " + i, status }));
    return route.fulfill({ json: path.endsWith("/events")
      ? { events: [{ sequence: 1, event: { runId: id, type: "plan", steps } }], cursor: 1, hasMore: false }
      : { claimId: id, runId: id, run: { id, status: id === "canceled" ? "cancelled" : id }, calls: [] } });
  });
  await signIn(page, f.base);
  await see(page.locator('[data-run-id="running"] .mau-run-plan [data-state=in_progress] .mau-paw')).toHaveCount(2);
  for (const [state, prefix, icon] of cases) {
    const run = page.locator(`[data-run-id="${state}"]`);
    const toggle = run.locator(".og-disclosure--room-run > .og-disclosure-row > button");
    const expected = prefix + "用时 10 秒 · 1/5 步";
    await see(toggle).toHaveText(expected);
    // Earlier disclosures can still be animating above this row. Target the button by keyboard.
    await toggle.press("Enter");
    await see(toggle).toHaveAttribute("aria-expanded", "true");
    await see(run.locator(".mau-run-plan li > span:first-child")).toHaveText([icon, icon, "✓", "!", ""]);
    await see(run.locator(".mau-run-plan .mau-paw, .mau-run-plan [data-state=in_progress]")).toHaveCount(0);
    await see(toggle).toHaveText(expected);
    await toggle.press("Enter");
    await see(toggle).toHaveAttribute("aria-expanded", "false");
    await see(run.locator(".mau-run-plan")).toBeHidden();
    await see(toggle).toHaveText(expected);
  }
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("keeps tool errors inside expandable rows after a successful retry", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  const id = "retry";
  const ledger = await fakeLedger(page, f.agent.id, () => ({
    state: "completed", runs: [{ claimId: id, runId: id, phase: "finished" }],
  }));
  ledger.ask(id, "检查文件", "running");
  ledger.reply(id, "已检查");
  ledger.turn(id, "completed");
  const error = "Missing input: " + "x".repeat(200) + " (line 42)";
  const tools = [
    { tool: "Bash", input: { command: "python3 check.py", description: "检查输入" }, error: "Invalid input", exitCode: 1, content: "checking" },
    { tool: "Read", input: { file_path: "/repo/input.txt" }, error },
    { tool: "Bash", input: { command: "pwd" }, exitCode: 0 },
    { tool: "Edit", input: { file_path: "/repo/check.py" }, error: "No matching lines" },
  ];
  const events = tools.map(({ tool, ...native }, index) => ({
    sequence: index + 1, event: { type: "native.tool", runId: id, phase: "finished", callId: String(index), tool, native },
  }));
  await page.route("**/communication/runs/**", route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/events")
    ? { events, cursor: events.length, hasMore: false }
    : { claimId: id, runId: id, run: { id, status: "completed" }, calls: [] } }));
  await signIn(page, f.base);
  const run = page.locator('.mau-run[data-run-id="retry"]');
  await run.locator(".og-disclosure--room-run > .og-disclosure-row > button").click();
  const stage = run.locator(".og-disclosure--exploration .og-disclosure-toggle");
  await see(stage).toHaveText("已运行 2 条命令 · 已探索 1 个文件");
  await stage.click();
  const rows = run.locator(".thread-activity-row");
  await see(rows).toHaveCount(4);
  await see(rows.first().locator(".thread-activity-row-title")).toHaveText("检查输入");
  await see(run.locator(".thread-activity-row-error")).toHaveCount(0);
  await see(run).not.toContainText(/Invalid input|Missing input|No matching lines/);
  for (const [index, detail] of [[0, "$ python3 check.py\n\nexit 1\n\nchecking\n\nInvalid input"], [1, error], [3, "No matching lines"]] as const) {
    const row = rows.nth(index);
    const button = row.locator(".thread-activity-row-toggle, .thread-activity-edit-diff-toggle");
    await button.click();
    await see(row.locator(".thread-activity-row-full-detail")).toHaveText(detail);
    await button.click();
    await see(row.locator(".thread-activity-row-full-detail")).toHaveCount(0);
  }
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("notices only lost steps, not shortened values, and shows reasoning from completed items", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const ledger = await fakeLedger(page, f.agent.id, (turnId) => ({ state: "completed", runs: [{claimId: turnId + "-claim", runId: turnId + "-run", phase: "finished"}] }));
  for (const [turnId, question, reply] of [["clipped", "问题一", "截断的回复"], ["lost", "问题二", "丢失的回复"]] as const) {
    ledger.ask(turnId, question, "running");
    ledger.reply(turnId, reply);
    ledger.turn(turnId, "completed");
  }
  await page.route("**/communication/runs/**", route => {
    const url = new URL(route.request().url()), claim = decodeURIComponent(url.pathname.split("/runs/")[1]!.split("/")[0]!), runId = claim.replace("-claim", "-run");
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { claimId: claim, runId,
      run: { id: runId, sessionId: "s", runtimeId: "r", status: "completed", answer: claim === "clipped-claim" ? "截断的回复" : "丢失的回复" }, calls: [] } });
    const reasoning = { runId, type: "native.notification", notification: { method: "item/completed", params: { threadId: "t", item: { id: "r", type: "reasoning", summary: ["先查看目录"], content: [] } } } };
    return route.fulfill({ json: { events: [{ sequence: 1, event: reasoning }], cursor: 1, hasMore: false, liveGap: false,
      historyTruncated: claim === "lost-claim", contentTruncated: claim === "clipped-claim" } });
  });
  await signIn(page, f.base);
  const [clipped, lost] = [page.locator('.mau-run[data-run-id="clipped-claim"]'), page.locator('.mau-run[data-run-id="lost-claim"]')];
  await see(clipped).toContainText("截断的回复");
  await see(clipped.locator(".mau-muted")).toHaveCount(0);
  await lost.getByRole("button", { name: "执行过程" }).click();
  await see(lost).toContainText("部分执行过程未能保留。");
  await clipped.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle").click();
  await see(clipped).toContainText("已思考");
  await see(clipped.locator(".mau-muted")).toHaveCount(0);
  // Only a redacted thought marker may be shown.
  await see(clipped).not.toContainText("先查看目录");
  await see(clipped.locator(".thread-activity-row-toggle")).toHaveCount(0);
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("an open conversation shows the complete answer once a live run finishes and Router serves its archive", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const runId = "live-run";
  let finished = false;
  const note = (method: string, params: Record<string, unknown>) => ({ runId, type: "native.notification", notification: { method, params: { threadId: "t", ...params } } });
  const item = { id: "answer", type: "agentMessage", phase: "final_answer" };
  // While running, the Host numbers events in its own sequence, fragments included.
  const live = [note("item/started", { item }), ...["第一段", "，第二段"].map((delta) => note("item/agentMessage/delta", { itemId: "answer", delta }))]
    .map((event, index) => ({ sequence: 101 + index, event }));
  // Once finished, Router serves its archive: completed items only, numbered from 1.
  const archive = [note("item/started", { item }), note("item/completed", { item: { ...item, text: "第一段，第二段，完整的最终回答。" } })]
    .map((event, index) => ({ sequence: index + 1, event }));
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: finished ? "completed" : "running",
    runs: [{claimId: "live-claim", runId, phase: finished ? "finished" : "running"}] }));
  ledger.ask("live-turn", "直播问题", "running");
  await page.route("**/communication/runs/**", route => {
    const url = new URL(route.request().url()), after = Number(url.searchParams.get("after") ?? 0);
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { claimId: "live-claim", runId, calls: [],
      run: { id: runId, sessionId: "s", runtimeId: "r", status: finished ? "completed" : "running", answer: finished ? "第一段，第二段，完整的最终回答。" : "" } } });
    const events = (finished ? archive : live).filter((entry) => entry.sequence > after);
    return route.fulfill({ json: { events, cursor: events.at(-1)?.sequence ?? after, hasMore: false, historyTruncated: false, liveGap: false } });
  });
  await signIn(page, f.base);
  const surface = page.locator(".mau-run");
  await see(surface).toHaveAttribute("aria-label", "正在执行");
  await see(surface).toContainText("第一段，第二段");
  // The run ends: Router stores the final reply and the turn's end, and serves the run's archive.
  finished = true;
  ledger.reply("live-turn", "第一段，第二段，完整的最终回答。");
  ledger.turn("live-turn", "completed");
  await see(surface).toHaveAttribute("aria-label", "已完成", { timeout: 10000 });
  await see(surface).toContainText("第一段，第二段，完整的最终回答。", { timeout: 5000 });
  await see(surface).toHaveCount(1);
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("keeps partner questions readable across cancellations, uncertain claims and history loading", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch();
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const turnReady = Promise.withResolvers<void>(), historyReady = Promise.withResolvers<void>();
  const ledger = await fakeLedger(page, f.agent.id, async id => {
    if (id === "canceled") return { state: id, runs: [] };
    if (id === "unknown") return { state: id, runs: [{ claimId: "uncertain", runId: null, phase: id }] };
    await turnReady.promise;
    return { state: "completed", runs: [{ claimId: "finished", runId: "run", phase: "finished" }] };
  });
  for (const state of ["canceled", "unknown", "completed"]) ledger.ask(state, "Question " + state, state, "chief");
  await page.route("**/communication/runs/**", async route => {
    await historyReady.promise;
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith("/events"))
      return route.fulfill({ json: { claimId: "finished", runId: "run", run: { id: "run", status: "completed", answer: "Done." }, calls: [] } });
    const event = { runId: "run", type: "native.tool", callId: "pwd", phase: "finished",
      native: { type: "commandExecution", command: "pwd", aggregatedOutput: "/repo", exitCode: 0 } };
    return route.fulfill({ json: { events: url.searchParams.get("after") === "0" ? [{ sequence: 1, event }] : [], cursor: 1, hasMore: false } });
  });
  try {
    await signIn(page, f.base);
    for (const [label, state] of [["已停止", "canceled"], ["执行中断，等待确认", "unknown"]]) {
      const toggle = page.getByRole("button", { name: "收到 chief 的询问 · " + label, exact: true });
      await toggle.click();
      const run = page.locator(".mau-run").filter({ has: toggle });
      await run.getByRole("button", { name: "消息原文" }).click();
      await see(run.locator(".thread-activity-row-message")).toHaveText("Question " + state);
    }
    const pending = page.getByRole("button", { name: "收到 chief 的询问", exact: true });
    await pending.click();
    const run = page.locator(".mau-run").filter({ has: page.getByRole("button", { name: /^收到 chief 的询问/ }) }).last();
    await run.getByRole("button", { name: "消息原文" }).click();
    turnReady.resolve();
    await see(run).toHaveAttribute("data-run-id", "finished");
    await see(run.locator(".og-disclosure--room-run")).toHaveCount(1);
    await see(run.locator(".thread-activity-row-message")).toHaveText("Question completed");
    historyReady.resolve();
    await see(run.locator(".thread-activity-row-title").last()).toContainText("pwd");
    await see(run.getByRole("button", { name: "收到 chief 的询问", exact: true })).toHaveAttribute("aria-expanded", "true");
    await see(run.locator(".thread-activity-row-message")).toHaveText("Question completed");
  } finally { turnReady.resolve(); historyReady.resolve(); }
}, 30000);

it.skipIf(!existsSync(webRoot + "index.html"))("keeps kernel diagnostics and MCP failure alerts out of chat and expanded steps", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = await chromium.launch({headless:true});
  cleanup.push(() => browser.close());
  const page = await browser.newPage({locale:"zh-CN", extraHTTPHeaders:f.edgeHeaders()});
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const runId = "mcp-run";
  const ledger = await fakeLedger(page, f.agent.id, () => ({state:"running", runs:[{runId,claimId:"mcp-claim",phase:"running"}]}));
  ledger.ask("mcp-turn", "检查工具状态", "running");
  const note = (method: string, params: Record<string, unknown>) => ({runId, type:"native.notification", notification:{method,params}});
  const events: Record<string, unknown>[] = [
    note("host/diagnostic", {category:"mcp",source:"codex_mcp",code:"timeout",message:"private"}),
    {runId, type:"diagnostic", code:"hook_failed"},
    note("mcpServer/startupStatus/updated", {name:"node_repl",status:"failed"}),
    note("item/completed", {item:{type:"mcpToolCall",server:"cua_repl",status:"failed"}}),
    {runId, type:"assistant.delta", text:"已收到检查请求"},
  ];
  await page.route("**/communication/runs/**", route => {
    const url = new URL(route.request().url()), after = Number(url.searchParams.get("after") ?? 0);
    if (!url.pathname.endsWith("/events")) return route.fulfill({json:{claimId:"mcp-claim",runId,calls:[],
      run:{id:runId,sessionId:"s",runtimeId:"r",status:"running",answer:""}}});
    return route.fulfill({json:{events:events.slice(after).map((event,i) => ({sequence:after+i+1,event})),
      cursor:events.length,hasMore:false,historyTruncated:false,liveGap:false}});
  });
  await signIn(page, f.base);
  const stream = page.locator(".room-chat-workspace-shell .room-message-stream");
  const surface = stream.locator(".mau-run");
  const checkChat = async () => {
    await see(stream).not.toContainText(/内核诊断|MCP 服务启动失败|MCP 工具调用失败|钩子执行失败|codex_mcp|private/);
    await see(surface.getByRole("alert")).toHaveCount(0);
  };
  // The last event confirms the batch was rendered. Diagnostics alone must not create a disclosure.
  await see(surface).toContainText("已收到检查请求");
  await checkChat();
  await see(surface.locator(".og-disclosure--room-run")).toHaveCount(0);
  events.push({runId, type:"native.tool", callId:"pwd", phase:"finished",
    native:{type:"commandExecution",command:"pwd",exitCode:0}});
  const toggle = surface.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({colorScheme:theme});
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    await see(toggle).toHaveAttribute("aria-expanded","false");
    await checkChat();
    await toggle.click();
    await see(surface.locator(".thread-activity-row-title")).toContainText("pwd");
    await checkChat();
    await toggle.click();
  }
  expect(errors).toEqual([]);
}, 30000);

for (const theme of ["light", "dark"] as const) it.skipIf(!existsSync(webRoot + "index.html"))("timeline replay in " + theme, async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, {profileId:"cloud"});
  await f.settled();
  const browser = await chromium.launch({headless:true});
  cleanup.push(()=>browser.close());
  const page = await browser.newPage({colorScheme:theme, viewport:{width:1440,height:1000},locale:"zh-CN",extraHTTPHeaders:f.edgeHeaders()});
  page.setDefaultTimeout(6000);
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.message));
  page.on("console",message=>{if(message.type()==="error") errors.push(message.text().slice(-220))});
  const shot=async(name:string)=>{if(process.env.MAU_SHOTS) {await page.waitForTimeout(450);await page.screenshot({path:process.env.MAU_SHOTS+"/"+theme+"-"+name+".png"})}};
  const runId="timeline";
  let finished=false;
  const unreadChat = "obs:" + f.agent.id + ":ps-" + "a".repeat(32);
  const ledger=await fakeLedger(page,f.agent.id,()=>({state:finished?"completed":"running",runs:[{claimId:"trace",runId,phase:finished?"finished":"running"}]}), unreadChat);
  ledger.ask("trace","请整理执行记录，检查改动并绘制流程图。","running");
  const time=new Date().toISOString();
  const threads = ["生成一份核对清单", "核对设计稿", "检查构建结果"].map((title, i) => ({
    title, id: "topic"+i, chatId: i === 2 ? unreadChat : "chat"+i, startedBy: {id:"prs_owner", name:"Alice"},
    createdAt:time, lastAt:time, turns:1, hot:true, working:i===0, waitingForPartner:i===1, autoTitle:i===0,
  }));
  await page.route("**/_mau/v1/agents/*/sessions*",route=>route.fulfill({json:{data:threads,active:threads,earlier:null}}));
  await page.route("**/_mau/v1/agents/*/workspace",route=>route.fulfill({json:{content:"# 执行过程\n\n检查、修改、验证。",revision:"a".repeat(64)}}));
  await page.route("**/web/chats/*/events*", route => {
    const chatId = decodeURIComponent(route.request().url().split("/chats/")[1]!.split("/")[0]!);
    const thread = threads.find(item => item.chatId === chatId);
    if (!thread) return route.fallback();
    const events = chatId === "chat0" ? [{ chatId, generation:1, seq:1, eventId:"first", at:time,
      kind:"message", role:"user", text:"生成一份核对清单", sender:{type:"person",id:"prs_owner",name:"Alice"}, channel:{kind:"web"} }] : [];
    return route.fulfill({json:{chatId,generation:1,lastSeq:events.length,mode:"page",events,olderCursor:null,newerCursor:null,inflight:[]}});
  });
  const trace=JSON.parse(gunzipSync(readFileSync(new URL("../web/ui/test/pages/fixtures/process-458.json.gz",import.meta.url))).toString())[402];
  const answer=["已更新 [overview.md](src/overview.md)，验证通过。","","> [!NOTE]","> 只显示需要你处理的事项。","","```mermaid","flowchart LR","  A[读取] --> B[修改] --> C[验证]","```","","$$","x^2 + y^2 = 1","$$"].join("\n");
  const steps=["检查记录","整理改动","验证输出"].map((title,i)=>({stepId:String(i),title,status:i===0?"completed":i===1?"in_progress":"pending"}));
  const events:any[]=[{type:"plan",steps}];
  const tool=(callId:string,phase:string,native:any)=>events.push({type:"native.tool",callId,phase,native,tool:native.name??native.type});
  await page.route("**/communication/runs/**",route=>{
    const url=new URL(route.request().url()),after=Number(url.searchParams.get("after")??0);
    if(!url.pathname.endsWith("/events"))return route.fulfill({json:{claimId:"trace",runId,calls:[],run:{id:runId,sessionId:"s",runtimeId:"codex",status:finished?"completed":"running",answer:finished?answer:"",createdAt:time}}});
    return route.fulfill({json:{events:events.slice(after).map((event,i)=>({sequence:after+i+1,event:{...event,runId}})),cursor:events.length,hasMore:false,historyTruncated:false,liveGap:false}});
  });
  try {
    // Observe the image at creation time. Production CSP disallows fetching blob URLs.
    await page.addInitScript(() => {
      const create = URL.createObjectURL;
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        if (blob instanceof Blob && blob.type === "image/svg+xml") {
          (window as any).diagramBlob = blob;
        }
        return url;
      };
    });
    await signIn(page,f.base);
    await see(page.locator(".mau-run-plan .mau-paw")).toBeVisible();
    await see(page.locator(".mcl-v2").first()).toBeVisible();
    await see(page.locator(".mcl-zz2").first()).toBeVisible();
    await see(page.locator(".mc-think")).toBeVisible();
    expect(await page.locator(".mcl-zz-3").first().evaluate(e=>getComputedStyle(e).animationDuration)).toBe("5s");
    expect(await page.locator(".mcl-strip-16").first().evaluate(e=>getComputedStyle(e).animationName)).toBe("mcl-strip-16");
    const entry = page.locator('.mau-thread-entry[data-thread="topic0"] strong');
    const sidebar = page.locator('[data-thread-row="topic0"] .mau-roster-thread-name');
    await see(entry).toHaveText("正在处理");
    await see(sidebar).toHaveText("正在处理");
    const marks = page.locator(".mau-roster-thread :is(.mau-thread-mark, .mau-thread-dot)");
    await see(marks).toHaveCount(3);
    const positions = await marks.evaluateAll(elements => elements.map(element => {
      const mark = element.getBoundingClientRect();
      const slot = element.parentElement!.getBoundingClientRect();
      const row = element.closest("button")!.getBoundingClientRect();
      return { id:element.closest("button")!.dataset.threadRow, x:mark.x+mark.width/2,
        dy:mark.y+mark.height/2-(row.y+row.height/2), slot:[slot.width,slot.height] };
    }));
    const xs = positions.map(position => position.x);
    expect(Math.max(...xs)-Math.min(...xs)).toBeLessThanOrEqual(1);
    for (const position of positions) {
      expect(position.slot).toEqual([16,16]);
      expect(Math.abs(position.dy)).toBeLessThanOrEqual(1);
    }
    await shot("plan");
    const unread = page.locator('[data-thread-row="topic2"]');
    const dot = unread.locator(".mau-thread-dot");
    const before = (await dot.boundingBox())!.x;
    await unread.hover();
    await see(dot).toBeVisible();
    expect((await dot.boundingBox())!.x).toBe(before - 24);
    await shot("hover");
    await page.mouse.move(700, 100);
    await see.poll(async () => (await dot.boundingBox())!.x).toBe(before);
    Object.assign(threads[0]!, {title:"整理核对清单", autoTitle:false});
    await see(entry).toHaveText("整理核对清单", {timeout:9000});
    await see(sidebar).toHaveText("整理核对清单", {timeout:9000});
    const toggle=page.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
    await toggle.click();
    const bash={type:"channel.progress",name:"Bash"};
    const wire=process.env.MAU_CHANNEL_FIXTURE ? JSON.parse(readFileSync(process.env.MAU_CHANNEL_FIXTURE,"utf8")) : undefined;
    if (wire) {
      expect(wire.map((row:{phase:string})=>row.phase)).toEqual(["started","finished"]);
      expect(JSON.stringify(wire)).not.toContain("PRIVATE");
      events.push(wire[0]);
    } else tool("channel","started",bash);
    await see(page.locator(".mc-type")).toBeVisible();
    await shot("channel");
    if(wire) events.push(wire[1]); else tool("channel","finished",bash);
    const read={type:"imageView",path:"image.png"};
    tool("image","started",read);
    await see(page.locator(".mc-scan")).toBeVisible();
    await shot("read");
    tool("image","finished",read);
    for(const [action,selector] of [["roster",".mc-chase"],["wait",".mc-sleep"]] as const) {
      events.push({type:"tool.started",tool:"partners",callId:action,input:{action}});
      await see(page.locator(selector)).toBeVisible();
      await shot(action);
      events.push({type:"tool.finished",tool:"partners",callId:action,result:{success:true}});
    }
    const edit={kind:"edit",title:"edit_file",name:"edit_file",sessionUpdate:"tool_call",rawInput:{Path:"src/overview.md"}};
    tool("update","started",edit);
    tool("update","finished",{...edit,status:"completed",sessionUpdate:"tool_call_update",content:[{type:"diff",path:"src/overview.md",oldText:"# 执行过程\n检查记录",newText:"# 执行过程\n检查记录并验证输出"}]});
    // An edit omitted from the reply must stay in the process, without an extra link below the answer.
    const notes = {...edit, rawInput:{Path:"src/notes.md"}};
    tool("notes","started",notes);
    tool("notes","finished",{...notes,status:"completed",sessionUpdate:"tool_call_update",
      content:[{type:"diff",path:"src/notes.md",oldText:"待检查",newText:"已检查"}]});
    for(const event of trace.events) {
      const item=event.notification?.params?.item;
      if(item?.phase==="final_answer" && item.text)item.text=answer;
      if(event.type==="model.response")event.text=answer;
      events.push(event);
    }
    events.push({type:"plan",steps:steps.map(x=>({...x,status:"completed"}))});
    finished=true;
    ledger.reply("trace",answer);
    ledger.turn("trace","completed");
    await see(page.locator(".mau-run")).toHaveAttribute("aria-label","已完成",{timeout:10000});
    if(await toggle.getAttribute("aria-expanded")!=="true")await toggle.click();
    const stage=page.locator(".og-disclosure--exploration .og-disclosure-toggle").first();
    await see(stage).toBeVisible();
    await stage.scrollIntoViewIfNeeded();
    await shot("process");
    await stage.click();
    await see(stage).toHaveAttribute("aria-expanded","true");
    const diff=page.locator(".thread-activity-edit-diff-toggle").first();
    await diff.click();
    await see(diff).toHaveAttribute("aria-expanded","true");
    expect(await page.locator(".thread-activity-row-detail").allTextContents()).toEqual([]);
    await shot("diff");
    await see(toggle).not.toContainText(/含异常退出|个错误/);
    await toggle.click();
    await see(page.locator(".mau-alert")).toBeVisible();
    await see(page.locator(".mau-alert")).not.toContainText("[!NOTE]");
    await see(page.locator(".katex").first()).toBeVisible();
    await see(page.locator(".mau-diagram")).toBeVisible({timeout:10000});
    await see.poll(()=>page.locator(".mau-diagram").evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBeGreaterThan(0);
    await see(stage).not.toBeVisible();
    await page.locator(".mau-alert").scrollIntoViewIfNeeded();
    await see(page.locator(".mau-file-links")).toHaveCount(0);
    await see(page.locator(".thread-md-file-link:visible")).toHaveText(["overview.md"]);
    await shot("answer");
    const diagram = await page.locator(".mau-diagram").evaluate(async () => {
      const doc = new DOMParser().parseFromString(await (window as any).diagramBlob.text(), "image/svg+xml");
      const host = document.createElement("div");
      const shadow = host.attachShadow({mode:"open"});
      shadow.append(document.importNode(doc.documentElement, true));
      document.body.append(host);
      try {
        const css = (selector: string) => getComputedStyle(shadow.querySelector(selector)!);
        const node = css(".node rect");
        return {fill:node.fill, stroke:node.stroke, radius:node.getPropertyValue("rx"), text:css(".node text").fill,
          edge:css(".flowchart-link").stroke, filter:node.filter, groupFilter:css(".node").filter};
      } finally { host.remove(); }
    });
    if (process.env.MAU_SHOTS) writeFileSync(process.env.MAU_SHOTS+"/"+theme+"-metrics.json", JSON.stringify({positions,diagram}));
    expect(diagram).toEqual({
      fill:theme==="dark"?"rgb(36, 36, 41)":"rgb(244, 244, 246)",
      stroke:theme==="dark"?"rgb(63, 63, 70)":"rgb(212, 212, 216)",
      text:theme==="dark"?"rgb(228, 228, 231)":"rgb(24, 24, 27)",
      edge:"rgb(113, 113, 122)", radius:"8px", filter:"none", groupFilter:"none",
    });
    await page.locator(".thread-md-file-link").filter({hasText:"overview.md"}).first().click();
    const head = page.locator(".mau-workspace .mau-side-head");
    await see(head.locator("div > strong")).toHaveAttribute("title","src/overview.md");
    await see(head.locator(".mau-side-close svg")).toBeVisible();
    await see(head.locator(".mau-side-action")).toHaveCount(0);
    await see(head.getByRole("button", { name: "保存" })).toHaveCount(0);
    const editor = page.locator(".mau-workspace .markdown-rich-editor .ProseMirror");
    await see(editor.locator("h1")).toHaveText("执行过程");
    await shot("editor");
    await editor.click();
    await page.keyboard.type("updated");
    const saving=page.waitForRequest(req=>req.url().endsWith("/workspace") && !!req.postDataJSON()?.save);
    await page.locator(".mau-workspace").getByRole("button",{name:"保存"}).click();
    expect((await saving).postDataJSON().save).toMatchObject({content:expect.stringContaining("updated"), revision:"a".repeat(64)});
    await see(head.getByRole("button", { name: "保存" })).toHaveCount(0);
    await head.locator(".mau-side-close").click();
    await see(head).toHaveCount(0);
    expect(errors).toEqual([]);
  } catch(error) {
    await shot("failure");
    console.log(errors,(await page.locator("body").innerText()).slice(0,460));
    throw error;
  }
},60000);

for (const theme of ["light", "dark"] as const) it.skipIf(!existsSync(webRoot + "index.html"))("routes local files and edits their source in " + theme, async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ colorScheme: theme, viewport: { width: 1440, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  page.setDefaultTimeout(5000);
  const errors: string[] = [], reads: string[] = [], messages: unknown[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.exposeFunction("recordNative", (value: unknown) => { messages.push(value); });
  await page.addInitScript(() => {
    Object.assign(window, { webkit: { messageHandlers: { mauNative: { postMessage: (window as any).recordNative } } } });
  });
  const ledger = await fakeLedger(page, f.agent.id, () => ({
    state: "completed", runs: [{ claimId: "files", runId: "files", phase: "finished" }],
  }));
  const external = ["report.HTML", "index.htm", "cover.png", "demo.mp4", "clip.wav", "guide.pdf", "archive.zip", "book.xlsx", "raw.xyz", "out/"];
  const paths = [...external, "main.ts", "settings.json", "guide.md"];
  const writes: string[] = [];
  const saved = new Map<string, string>();
  const firstWrite = Promise.withResolvers<void>();
  ledger.ask("files", "请整理项目文件。", "completed");
  ledger.reply("files", paths.map(name => `[${name}](file:///demo/${name})`).join(" · ") + " · [普通网页](https://example.test/report) · [上级](../notes.md)");
  await page.route("**/_mau/v1/agents/*/workspace", async route => {
    const { path, save } = route.request().postDataJSON();
    if (save) {
      writes.push(save.content);
      await firstWrite.promise;
      saved.set(path, save.content);
    } else reads.push(path);
    const content = path.endsWith(".ts") ? 'const count: number = 12;\nconsole.log("ready");\n'.repeat(80)
      : path.endsWith(".json") ? '{\n  "enabled": true,\n  "count": 12\n}'
      : path.endsWith(".md") ? "# 指南\n\n第一段。" : "<title>Demo</title>";
    return route.fulfill({ json: { content: saved.get(path) ?? content, revision: "a".repeat(64), ...(path.endsWith(".ts") ? {localPath: path} : {}) } });
  });
  await signIn(page, f.base);
  const link = (name: string) => page.locator(`[data-resource-path="/demo/${name}"]`);
  const panel = page.locator(".mau-workspace");
  const ordinary = page.locator(".thread-md-link").filter({ hasText: "普通网页" });
  const styleOf = (el: Element) => {
    const s = getComputedStyle(el);
    return [s.color, s.backgroundColor, s.padding, s.borderRadius, s.textDecorationLine, s.textDecorationColor];
  };
  await see(ordinary).toBeVisible();
  await see(page.locator('[data-resource-path="../notes.md"]')).toHaveCount(0);
  const plain = await ordinary.evaluate(styleOf);
  expect(plain[4]).toBe("none");
  await ordinary.hover();
  const hovered = await ordinary.evaluate(styleOf);
  expect(hovered[4]).toBe("underline");
  for (const name of ["report.HTML", "index.htm"]) {
    await see(link(name).locator("svg")).toHaveCount(0);
    expect(await link(name).evaluate(styleOf)).toEqual(plain);
    await link(name).hover();
    expect(await link(name).evaluate(styleOf)).toEqual(hovered);
  }
  await see(link("main.ts").locator("svg.lucide-file-text")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("mau:path-missing")));
  await see(page.getByText("未找到文件或目录，请检查路径")).toBeVisible();
  for (const name of external) await link(name).click();
  await see.poll(() => messages).toEqual(external.map(name => ({ action: "openPath", path: "/demo/" + name })));
  await see(panel).toHaveCount(0);
  expect(reads).toEqual([]);
  await link("report.HTML").click({ button: "right" });
  const item = (name: string) => page.getByRole("menuitem", { name });
  await see(item("在 Finder 中显示")).toBeVisible();
  await see(item("复制路径")).toBeVisible();
  await item("在侧栏打开源码").click();
  await see(panel.locator(".cm-content")).toHaveText("<title>Demo</title>");
  for (const name of ["main.ts", "settings.json"]) {
    await link(name).click();
    await see(panel.locator("strong").first()).toHaveText(name);
    await see(panel.locator(".cm-lineNumbers")).toBeVisible();
    await see(panel.locator(".cm-activeLineGutter")).toBeVisible();
    await see.poll(() => panel.locator(".cm-line span").evaluateAll(nodes =>
      new Set(nodes.map(node => getComputedStyle(node).color)).size)).toBeGreaterThan(1);
    const style = await panel.locator(".cm-scroller").evaluate(el => {
      const css = getComputedStyle(el);
      return { font: css.fontFamily, height: parseFloat(css.lineHeight) / parseFloat(css.fontSize) };
    });
    expect(style.font).toContain("monospace");
    expect(style.height).toBeLessThan(1.6);
    if (name === "main.ts") {
      expect(await panel.evaluate(el => [...el.querySelectorAll("*")].filter(node =>
        /auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1
      ).map(node => node.classList[0]))).toEqual(["cm-scroller"]);
      await panel.getByRole("button", { name: "用系统默认程序打开" }).click();
      await panel.getByRole("button", { name: "在 Finder 中显示" }).click();
      await see.poll(() => messages.slice(-2)).toEqual(["openPath", "revealPath"].map(action => ({ action, path: "/demo/main.ts" })));
    }
    if (name === "settings.json") await see(panel.getByRole("button", { name: "用系统默认程序打开" })).toHaveCount(0);
    const save = panel.getByRole("button", { name: "保存" });
    await see(save).toHaveCount(0);
    await panel.locator(".cm-line").first().click();
    await page.keyboard.type("x");
    await see(save).toBeEnabled();
    expect(await panel.locator("header button").evaluateAll(buttons => buttons.map(button => button.offsetHeight)))
      .toEqual(name === "main.ts" ? [32, 32, 32, 32] : [32, 32]);
    const shortcut = theme === "light" ? "Control+s" : "Meta+s";
    if (name === "main.ts") {
      await page.keyboard.press(shortcut);
      await see(save).toHaveAttribute("aria-busy", "true");
      await see(save).toBeDisabled();
      await page.keyboard.press(shortcut);
      await page.keyboard.type("later");
      firstWrite.resolve();
      await see(save).toBeEnabled();
      await see(panel.locator(".cm-line").first()).toContainText("xlater");
      expect(writes).toHaveLength(1);
    }
    await page.keyboard.press(shortcut);
    await see(save).toHaveCount(0);
  }
  await link("guide.md").click();
  await see(panel.locator(".ProseMirror h1")).toHaveText("指南");
  const paragraph = panel.locator(".ProseMirror p").first();
  await paragraph.click();
  await page.keyboard.type("x");
  await see(panel.getByRole("button", { name: "保存" })).toBeEnabled();
  await page.keyboard.press("ControlOrMeta+z");
  await see(paragraph).toHaveText("第一段。");
  await see(panel.getByRole("button", { name: "保存" })).toHaveCount(0);
  expect(writes).toHaveLength(3);
  expect(reads).toEqual(["/demo/report.HTML", "/demo/main.ts", "/demo/settings.json", "/demo/guide.md"]);
  expect(errors).toEqual([]);
}, 40000);

it.skipIf(!existsSync(webRoot + "index.html"))("previews native text without an editor, draft or save shortcut", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  page.setDefaultTimeout(5000);
  const messages: unknown[] = [], writes: unknown[] = [], errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.exposeFunction("recordNative", (message: unknown) => { messages.push(message); });
  await page.addInitScript(() => {
    Object.assign(window, { webkit: { messageHandlers: { mauNative: { postMessage: (window as any).recordNative } } } });
  });
  const agents = (await f.api("/agents")).data;
  agents.data[0].environment.execution = "native";
  await page.route("**/_mau/v1/agents", route => route.fulfill({ json: agents }));
  const ledger = await fakeLedger(page, f.agent.id, () => ({
    state: "completed", runs: [{ claimId: "preview", runId: "preview", phase: "finished" }],
  }));
  ledger.ask("preview", "打开导出文件", "completed");
  const files = [
    ["~/Downloads/guide.md", "/demo/Downloads/guide.md", "# 指南\n\n第一段。", "h1", "指南"],
    ["../settings.json", "/demo/settings.json", '{"enabled":true}', "pre", '{"enabled":true}'],
    ["/demo/main.ts", "/demo/main.ts", "const count = 12;", "pre", "const count = 12;"],
  ] as const;
  const sensitive = "/demo/.ssh/config.json";
  ledger.reply("preview", [...files.map(([path]) => path), sensitive].map(path => `[${path}](${path})`).join(" · "));
  await page.route("**/_mau/v1/agents/*/workspace", route => {
    const { path, save } = route.request().postDataJSON();
    if (save) writes.push(save);
    if (path === sensitive) return route.fulfill({ json: { localPath: path, preview: null, reason: "sensitive" } });
    const [, localPath, content] = files.find(([name]) => name === path)!;
    return route.fulfill({ json: { localPath, content, readOnly: true } });
  });
  await signIn(page, f.base);
  const panel = page.locator(".mau-workspace");
  const link = (path: string) => page.locator(`.room-message-stream [data-resource-path="${path}"]`);
  const checkOpenActions = async (localPath: string) => {
    const header = panel.locator("header");
    await see(header.locator("button.mau-side-action svg")).toHaveCount(2);
    for (const name of ["用系统默认程序打开", "在 Finder 中显示"])
      await header.getByRole("button", { name }).click();
    await see.poll(() => messages.slice(-2)).toEqual(["openPath", "revealPath"].map(action => ({ action, path: localPath })));
  };
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const [path, localPath, , selector, expected] of files) {
      await link(path).click();
      await see(panel.getByText("只读", { exact: true })).toBeVisible();
      await see(panel.locator("header strong")).toHaveAttribute("title", localPath);
      await see(panel.locator(selector)).toHaveText(expected);
      await see(panel.locator('.af-file-editor, [contenteditable="true"], textarea')).toHaveCount(0);
      await panel.locator(selector).click();
      await page.keyboard.type("x");
      await page.keyboard.press(theme === "light" ? "Control+s" : "Meta+s");
      await see(panel.locator(selector)).toHaveText(expected);
      await see(panel.getByRole("button", { name: "保存" })).toHaveCount(0);
      await checkOpenActions(localPath);
    }
    await link(sensitive).click();
    await see(panel.getByRole("status")).toContainText("可能包含密钥");
    await see(panel.locator("code")).toHaveText(sensitive);
    await see(panel.locator(".mau-side-body button")).toHaveCount(0);
    await checkOpenActions(sensitive);
  }
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
}, 40000);

it.skipIf(!existsSync(webRoot + "index.html"))("recovers progress in place, keeps the committed cursor and separates stop, refresh and terminal delivery", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = await chromium.launch();
  cleanup.push(() => instance.close());
  const page = await instance.newPage({locale:"zh-CN", extraHTTPHeaders:f.edgeHeaders(), reducedMotion:"reduce"});
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install();
  const runId = "poll-run", cursors: number[] = [];
  let state = "running", mode = "first", stops = 0;
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state, runs: [{claimId:"poll", runId, phase:state === "running" ? "running" : "finished"}] }));
  ledger.ask("poll-turn", "进度恢复测试", "running");
  await page.route("**/turns/poll-turn/cancel", route => {
    stops++;
    return route.fulfill(stops === 1 ? {status:500, json:{error:"operation_failed"}} : {json:{status:"accepted"}});
  });
  await page.route("**/communication/runs/**", route => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { run: { id:runId, status:"running", answer:"" }, calls:[] } });
    const after = Number(url.searchParams.get("after"));
    cursors.push(after);
    if (mode === "first" || mode === "once") {
      mode = "ok";
      return route.fulfill({status:500, json:{error:"operation_failed"}});
    }
    if (mode === "down") return route.fulfill({status:503, json:{error:"host_unavailable"}});
    if (mode === "denied") return route.fulfill({status:403, json:{error:"forbidden"}});
    const events = [{sequence:1, event:{runId, type:"native.tool", callId:"cmd", phase:"started",
      native:{type:"commandExecution", command:"pwd"}}},
      {sequence:2, event:{runId, type:"assistant.delta", text:"上次收到的内容"}}].filter(item => item.sequence > after);
    return route.fulfill({json:{events, cursor:2, hasMore:false, historySource:"host"}});
  });
  await signIn(page, f.base);
  const surface = page.locator(".mau-run"), row = surface.locator(".og-disclosure--room-run > .og-disclosure-row");
  await see(surface).toContainText("上次收到的内容", {timeout:10000});
  expect(cursors.slice(0,2)).toEqual([0,0]);
  mode = "once";
  await see.poll(() => cursors.length, {timeout:10000}).toBeGreaterThanOrEqual(4);
  expect(cursors.slice(2,4)).toEqual([2,2]);
  await see(surface.getByRole("alert")).toHaveCount(0);
  await see(surface).not.toContainText("正在重连");
  await surface.getByRole("button", {name:"停止",exact:true}).click();
  await surface.getByRole("button", {name:"重试停止"}).click();
  await see.poll(() => stops).toBe(2);
  mode = "down";
  await see(row).toContainText("进度更新暂时中断，正在重连", {timeout:10000});
  await see(surface).toContainText("上次收到的内容");
  await see(surface.getByRole("alert")).toHaveCount(0);
  await see(row).not.toContainText("立即刷新");
  mode = "ok";
  await see(row).not.toContainText("正在重连", {timeout:10000});
  mode = "down";
  await see(row).toContainText("正在重连", {timeout:10000});
  await page.clock.fastForward(31000);
  const refresh = row.getByRole("button", {name:"立即刷新"});
  await see(refresh).toBeEnabled();
  await page.screenshot({path:"/tmp/mau-progress-reconnecting.png"});
  mode = "denied";
  await refresh.click();
  await see(row).toContainText("无权查看此执行进度");
  await see(surface.locator(".mau-action")).toHaveCount(0);
  const count = cursors.length;
  await page.clock.fastForward(20000);
  expect(cursors.length).toBe(count);
  mode = "down";
  await refresh.click();
  await see.poll(() => cursors.length).toBeGreaterThan(count);
  state = "completed";
  ledger.reply("poll-turn", "已收到最终答复");
  ledger.turn("poll-turn", "completed");
  await see(surface).toHaveAttribute("aria-label", "已完成");
  await see(surface).toContainText("已收到最终答复");
  await see(surface).not.toContainText("正在重连");
  expect(stops).toBe(2);
  expect(errors).toEqual([]);
}, 60000);

it.skipIf(!existsSync(webRoot + "index.html"))("stops an invalid first read after one rebuild and recovers manually without a process row", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = await chromium.launch();
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const runId = "early-run", reads: string[] = [];
  let invalid = true;
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: "running", runs: [{ claimId: "early", runId, phase: "running" }] }));
  ledger.ask("early-turn", "首次读取测试", "running");
  await page.route("**/communication/runs/**", route => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { run: { id: runId, status: "running", answer: "" }, calls: [] } });
    reads.push(url.searchParams.get("after")!);
    return route.fulfill({ json: { events: [], cursor: invalid ? -1 : 0, hasMore: false } });
  });
  await signIn(page, f.base);
  const surface = page.locator(".mau-run");
  await see(surface).toContainText("执行进度数据异常");
  await see(surface.locator(".mau-action")).toHaveCount(0);
  await page.waitForTimeout(1600);
  expect(reads).toEqual(["0", "0"]);
  invalid = false;
  await surface.getByRole("button", { name: "立即刷新" }).click();
  await see(surface).toHaveAttribute("aria-label", "正在执行");
  await see(surface.locator(".mau-action")).toHaveCount(1);
}, 20000);

const agyForm = {
  mode: "form", message: "请选择时间和主题",
  requestedSchema: { type: "object", required: ["q1", "q2"], properties: {
    q1: { type: "string", title: "出发时间", oneOf: [{ const: "1", title: "清晨" }, { const: "2", title: "傍晚" }] },
    q1_other: { type: "string", title: "补充时间" },
    q2: { type: "array", title: "活动主题", minItems: 1, maxItems: 2,
      items: { anyOf: [{ const: "1", title: "徒步" }, { const: "2", title: "观星" }, { const: "3", title: "骑行" }] } },
    q2_other: { type: "string", title: "其他活动" },
  } },
};

// Read the composited pixels across the left edge, including the hairline on white glass.
async function checkCardEdge(card: Locator, theme: "light" | "dark", docked: boolean) {
  const page = card.page();
  await page.emulateMedia({ colorScheme: theme });
  await see(page.locator("html")).toHaveAttribute("data-theme", theme);
  await see(card).toBeVisible();
  await see(card).toHaveCSS("border-left-width", docked ? "0px" : "1px");
  const tokens = await card.evaluate(el => {
    const style = getComputedStyle(el);
    return ["--thread-card-bg", "--c-surface"].map(key => style.getPropertyValue(key).trim());
  });
  expect(tokens.every(Boolean)).toBe(true);
  expect(tokens[0]).not.toBe(tokens[1]);
  await card.scrollIntoViewIfNeeded();
  if (process.env.MAU_SHOTS) await page.screenshot({ path: process.env.MAU_SHOTS + "/agy-" + theme + (docked ? "-dock" : "-inline") + ".png" });
  const box = (await card.boundingBox())!;
  const png = await page.screenshot({ animations: "disabled", scale: "css",
    clip: { x: Math.floor(box.x) - 8, y: Math.floor(box.y + box.height / 2), width: 18, height: 1 } });
  const row = await page.evaluate(async data => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    return Array.from({ length: image.width }, (_, x) => {
      const [r, g, b] = ctx.getImageData(x, 0, 1, 1).data;
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    });
  }, png.toString("base64"));
  expect(row[0]! > 150).toBe(theme === "light");
  expect(Math.max(...row.slice(7, 16).map(value => Math.abs(value - row[0]!))), theme + " " + row).toBeGreaterThan(8);
}

it.skipIf(!existsSync(webRoot + "index.html"))("docks AGY elicitation once, sends typed content, summarizes titles and renders a distinct inline fallback", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
  const finish = f.hold();
  await f.say(id, "规划周末活动");
  const turn = await f.turnOf(id), run = f.runs.get(turn.runId)!;
  function ask(callId: string, input: unknown = agyForm, name = "elicitation/create") {
    const call = { id: callId, runId: turn.runId, kind: "interaction", name, input, status: "pending",
      deadlineAt: new Date(Date.now() + 90_000).toISOString(), result: undefined as unknown };
    run.calls.push(call);
    run.answers.set(callId, result => { call.result = result; });
    return call;
  }
  const first = ask("agy-accept");
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ viewport: { width: 1280, height: 900 }, locale: "zh-CN",
    reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await signIn(page, f.base);
  const stream = page.locator(".room-chat-workspace-shell .room-message-stream");
  const dock = page.locator(".mau-question-dock .thread-question-card");
  await see(dock).toHaveCount(1);
  await see(page.locator(".mau-run .thread-question-card, .mau-interaction")).toHaveCount(0);
  await see(stream).toContainText("等待你回答 · 出发时间");
  for (const theme of ["light", "dark"] as const) await checkCardEdge(dock, theme, true);
  await see(dock.locator(".pending-card-footer button")).toHaveText(["拒绝回答", "下一步"]);
  await dock.getByRole("textbox").fill("六点");
  const next = dock.getByRole("button", { name: "下一步" });
  await see(next).toBeDisabled();
  await dock.getByText("清晨", { exact: true }).click();
  await next.click();
  const submit = dock.getByRole("button", { name: "提交", exact: true });
  await see(submit).toBeDisabled();
  await dock.getByText("徒步", { exact: true }).click();
  await dock.getByText("观星", { exact: true }).click();
  await see(dock.getByRole("button", { name: /骑行/ })).toBeDisabled();
  await dock.getByRole("textbox").fill("摄影");
  await submit.click();
  // What was asked is a row of the turn's process, titled by how many questions and how they ended.
  const summaries = stream.locator(".mau-run .thread-question-summary");
  const process = stream.locator(".mau-run .og-disclosure--room-run > .og-disclosure-row .og-disclosure-toggle").last();
  const openProcess = async () => { if (await process.getAttribute("aria-expanded") === "false") await process.click(); };
  const openSummary = async (index: number, heading: string) => {
    await openProcess();
    const card = summaries.nth(index), toggle = card.locator(".og-disclosure-toggle");
    await see(toggle).toHaveText(heading);
    await see(card.locator(".thread-question-summary-body")).toBeHidden();
    await toggle.click();
    await see(card.locator(".thread-question-summary-body")).toBeVisible();
    return card;
  };
  await openSummary(0, "问了 2 个问题");
  await see(summaries.locator(".thread-question-summary-answer")).toHaveText(["清晨、六点", "徒步、观星、摄影"]);
  expect(first.result).toEqual({ action: "accept", content: { q1: "1", q1_other: "六点", q2: ["1", "2"], q2_other: "摄影" } });
  await see(dock).toHaveCount(0);
  const declined = ask("agy-decline");
  await dock.getByRole("button", { name: "拒绝回答" }).click();
  await openProcess();
  await see(summaries.nth(1)).toContainText("跳过了 2 个问题");
  expect(declined.result).toEqual({ action: "decline" });
  const canceled = ask("agy-cancel");
  await dock.getByRole("textbox").press("Escape");
  await openProcess();
  await see(summaries.nth(2)).toContainText("已取消提问");
  expect(canceled.result).toEqual({ action: "cancel" });

  const method = "item/tool/requestUserInput";
  const questions = ["one", "two", "three"].map(id => ({ id, question: id, options: [{ label: "A" }, { label: "B" }] }));
  const partial = ask("codex-partial", { questions }, method);
  const skip = dock.getByRole("button", { name: "跳过", exact: true });
  await skip.click();
  await see(dock).toContainText("two");
  await dock.getByText("B", { exact: true }).click();
  await see(dock).toContainText("three");
  await dock.getByText("A", { exact: true }).click();
  expect(partial.result).toBeUndefined();
  await dock.getByRole("button", { name: "上一题" }).click();
  await see(dock.locator(".thread-question-option.selected")).toContainText("B");
  await dock.getByRole("button", { name: "下一题" }).click();
  await see(dock.locator(".thread-question-option.selected")).toContainText("A");
  const heightBeforeFailure = await dock.evaluate(card => card.getBoundingClientRect().height);
  await page.route("**/cards/*/answer", route => route.fulfill({ status: 503, json: { error: "request_failed" } }), { times: 1 });
  await submit.click();
  const footer = dock.locator(".thread-question-write .pending-card-footer");
  await see(footer.getByRole("alert")).toHaveText("提交失败，请重试");
  await see(footer.getByRole("button")).toHaveText(["跳过", "提交"]);
  expect(await dock.evaluate(card => card.getBoundingClientRect().height)).toBe(heightBeforeFailure);
  await submit.click();
  await see(dock).toHaveCount(0);
  const answered = await openSummary(3, "问了 3 个问题 · 跳过 1 个");
  await see(answered.locator(".thread-question-summary-prompt")).toHaveText(["one", "two", "three"]);
  await see(answered.locator(".thread-question-summary-answer")).toHaveText(["已跳过", "B", "A"]);
  expect(partial.result).toEqual({ answers: { two: { answers: ["B"] }, three: { answers: ["A"] } } });
  for (const close of [false, true]) {
    const skipped = ask("codex-skip-" + close, { questions }, method);
    if (close) await dock.getByRole("button", { name: "全部跳过" }).click();
    else for (const _ of questions) await skip.click();
    await see(dock).toHaveCount(0);
    const result = await openSummary(close ? 5 : 4, "跳过了 3 个问题");
    await see(result.locator(".thread-question-summary-answer")).toHaveText(["已跳过", "已跳过", "已跳过"]);
    expect(skipped.result).toEqual({ answers: {} });
  }
  // Other interactions use the same slot without becoming questionnaire pages.
  const form = ask("structured", { message: "补充信息", requestedSchema: { type: "object", properties: {
    count: { type: "integer", minimum: 0 }, email: { type: "string", format: "email" },
    tags: { type: "array", items: { type: "string", enum: ["alpha"] } },
  }, required: ["count", "tags"] } });
  const extra = page.locator(".mau-question-dock .mau-interaction");
  await see(extra.locator('input[type="email"]')).toBeVisible();
  await extra.locator('input[name="count"]').fill("1.5");
  await extra.getByRole("button", { name: "提交回答" }).click();
  await see(extra.getByRole("alert")).toBeVisible();
  expect(form.result).toBeUndefined();
  await extra.locator('input[name="count"]').fill("3");
  await extra.getByRole("button", { name: "提交回答" }).click();
  await see(extra).toHaveCount(0);
  expect(form.result).toEqual({ action: "accept", content: { count: 3, tags: [] } });
  ask("url", { mode: "url", message: "完成验证", url: "https://example.test/verify" });
  await see(extra.getByRole("link")).toHaveAttribute("href", "https://example.test/verify");
  await extra.getByRole("button", { name: "已完成此步骤" }).click();
  await see(extra).toHaveCount(0);
  ask("native", {}, "custom/native");
  const editor = extra.locator(".thread-approval-input");
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    await see(editor).toBeVisible();
    await see.poll(() => editor.evaluate((input, theme) => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      const sample = (color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return ctx.getImageData(0, 0, 1, 1).data[0]!;
      };
      const ancestors: Element[] = [];
      for (let el: Element | null = input; el; el = el.parentElement) ancestors.unshift(el);
      let fill = 0;
      for (const el of ancestors) fill = sample(getComputedStyle(el).backgroundColor);
      const ink = sample(getComputedStyle(input).color);
      return theme === "dark" ? fill < 90 && ink > 150 : fill > 200 && ink < 100;
    }, theme)).toBe(true);
  }
  await extra.getByRole("button", { name: "提交回答" }).click();
  await see(extra).toHaveCount(0);
  // A read-only conversation has no composer or portal slot. Keep the real message stream and theme.
  ask("agy-inline");
  await see(dock).toBeVisible();
  await page.route(/\/_agent-router\/v1\/web\/chats(?:\/[^/?]+)?(?:\?|$)/, async route => {
    const response = await route.fetch(), body = await response.json();
    for (const chat of body.data ?? [body]) chat.readOnly = true;
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await see(page.locator(".mau-replacement[data-readonly]")).toBeVisible();
  await see(page.locator(".mau-question-dock")).toHaveCount(0);
  const inline = stream.locator(".mau-run .thread-question-card");
  for (const theme of ["light", "dark"] as const) await checkCardEdge(inline, theme, false);
  finish(turn);
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!existsSync(webRoot + "index.html"))("restores segmented replies from the ledger and acts on the hovered segment only", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" }); await f.settled();
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } },
  }));
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: "completed", runs: [
    { claimId: "prior", runId: "prior", phase: "finished", summary: { durationMs: 34000, plan: { done: 1, total: 1 } } },
    { claimId: "report", runId: "run", phase: "finished", summary: { durationMs: 50000, plan: { done: 2, total: 2 } } },
  ] }));
  const segments = [{ id: "report", text: "|结果|数量|\n|---|---|\n|通过|120|" }, { id: "note", text: "这是尾注" }];
  const text = segments.map(s => s.text).join("\n\n");
  ledger.ask("details", "实测", "completed"); ledger.reply("details", text, true, segments);
  let reads = 0;
  await page.route("**/communication/runs/**", route => {
    reads++;
    const url = new URL(route.request().url()), claim = url.pathname.split("/runs/")[1]!.split("/")[0]!;
    const runId = claim === "prior" ? "prior" : "run";
    if (!url.pathname.endsWith("/events")) return route.fulfill({ json: { claimId: claim, runId, calls: [],
      run: { id: runId, sessionId: "s", runtimeId: "agy", status: "completed", answer: "旧轮询快照" } } });
    // Native tool ids may be reused after a retry.
    const events = [{ type: "tool.started", runId, callId: "same", tool: claim === "prior" ? "read_file" : "search", input: {} },
      { type: "tool.finished", runId, callId: "same", tool: claim === "prior" ? "read_file" : "search", result: { success: true } }];
    const cursor = Number(url.searchParams.get("after") ?? 0);
    return route.fulfill({ json: { events: events.slice(cursor).map((event, i) => ({ sequence: i + cursor + 1, event })),
      cursor: 2, hasMore: false, historyTruncated: false, liveGap: false } });
  });
  await signIn(page, f.base);
  const article = page.locator('[data-room-message-id="turn:details"]');
  const bubbles = article.locator(".room-chat-bubble"), bar = article.locator(".room-message-toolbar");
  await see(bubbles).toHaveCount(2);
  await page.reload();
  await see(bubbles.first().locator("table")).toContainText("120");
  await see(article.locator(".og-disclosure--room-run")).toHaveCount(1);
  await see(article.locator(".og-disclosure-summary")).toContainText("3/3");
  await see(article.locator(".og-disclosure-summary")).toContainText("1 分 24 秒");
  await see(article.locator(".og-disclosure-summary")).not.toContainText("✓");
  expect(reads).toBe(0);
  const toggle = article.locator(".og-disclosure-toggle").first();
  await toggle.click();
  await see(article).toContainText("已探索 1 个文件 · 已搜索 1 次");
  await see(article).not.toContainText("旧轮询快照");
  await see(article.locator(".og-disclosure--room-run")).toHaveCount(1);
  await see(bubbles).toHaveCount(2);
  await toggle.click();
  expect(await bubbles.evaluateAll(nodes => nodes[1]!.getBoundingClientRect().top - nodes[0]!.getBoundingClientRect().bottom)).toBe(8);
  for (const [i, part] of segments.entries()) {
    await bubbles.nth(i).hover();
    await see(bar).toBeVisible();
    await see.poll(async () => Math.abs((await bar.boundingBox())!.y - (await bubbles.nth(i).boundingBox())!.y)).toBeLessThan(2);
    await bar.getByRole("button", { name: /复制/ }).click();
    await see(page.locator("html")).toHaveAttribute("data-copied", part.text);
  }
  await bar.getByRole("button", { name: "更多操作" }).click();
  await page.getByText("复制全部回复", {exact:true}).click();
  await see(page.locator("html")).toHaveAttribute("data-copied", text);
  await bubbles.last().hover(); await bar.getByRole("button", {name:"更多操作"}).click();
  await page.getByText("删除", {exact:true}).click();
  await see(article.locator('[data-segment-id]')).toHaveCount(2);
  await see(article).toHaveAttribute("data-delete-pending", "true");
  await page.getByRole("dialog").getByText("取消").click();
  await bubbles.last().hover(); await bar.getByRole("button", {name:"回复"}).click();
  await see(page.locator(".room-composer")).toContainText("这是尾注");
  await see(page.locator(".room-composer")).not.toContainText("120");
  const post = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/messages"));
  const box = page.getByRole("textbox", {name:"发送消息…"});
  await box.fill("补充说明"); await box.press("Enter");
  expect((await post).postDataJSON()).toMatchObject({ replyTo: "ev_3", replySegmentId: "note", text: "补充说明" });
}, 30000);
