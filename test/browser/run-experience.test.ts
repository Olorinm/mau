import { see, session } from "./session.js";
import { afterEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { type Page, type WebSocketRoute } from "@playwright/test";
import { mauFixture } from "../fixtures/mau.js";
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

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

it("shows tool events and streamed text, restores approvals on refresh, submits native decisions once, answers questions, stops and retains expanded detail through final reply delivery", async () => {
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
      emit({ type: "native.notification", notification: { method: "host/diagnostic",
        params: { category: "mcp", source: "codex_mcp", code: "timeout", message: "private-diagnostic" } } });
      emit({ type: "diagnostic", code: "hook_failed" });
      emit({ type: "native.notification", notification: { method: "mcpServer/startupStatus/updated", params: { name: "node_repl", status: "failed" } } });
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
  const instance = session(cleanup);
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page, f.base);
  // The partner is in the header row before any chat exists; a click opens the DM.
  await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
  const composer = page.getByPlaceholder("发送消息…"); await see(composer).toBeVisible();
  await composer.fill("测试执行过程"); await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await see(page.locator(".mau-run")).toContainText("第一段", { timeout: 12000 });
  const processToggle = page.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  const diagnostics = /内核诊断|MCP 服务启动失败|MCP 工具调用失败|钩子执行失败|codex_mcp|private-diagnostic/;
  await see(page.locator(".room-chat-stream")).not.toContainText(diagnostics);
  await see(processToggle).toBeVisible();
  await processToggle.click();
  await see(page.locator(".mau-run")).toContainText("pwd");
  await see(page.locator(".room-chat-stream")).not.toContainText(diagnostics);
  emit({ type: "assistant.delta", text: "，第二段" });
  await see(page.locator(".mau-run")).toContainText("第一段，第二段");
  await see(processToggle).toHaveAttribute("aria-expanded", "true");
  emit({ type: "native.tool", callId: "cmd-1", phase: "finished", native: { type: "commandExecution", command: "pwd", aggregatedOutput: "/workspace", exitCode: 0 } });
  calls.push({ id: "approval", runId: run!.id, kind: "interaction", name: "item/commandExecution/requestApproval", input: { itemId: "cmd-1", command: "pwd", reason: "Approve fixture command" }, status: "pending", deadlineAt: new Date(Date.now() + 60000).toISOString() });
  await see(page.locator(".mau-run")).toHaveAttribute("aria-label", "等待你的回应");
  await page.reload();
  await see(page.locator(".mau-run")).toContainText("第一段，第二段");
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
  const mcp = { type: "native.tool", callId: "task", tool: "render", server: "media" };
  const item = { type: "mcpToolCall", id: mcp.callId, tool: mcp.tool, server: mcp.server, arguments: { description: "生成预览" } };
  const progress = (message: string) => emit({ type: "native.tool", callId: mcp.callId, phase: "updated",
    summary: message, native: { itemId: mcp.callId, message } });
  emit({ ...mcp, phase: "started", native: { ...item, status: "inProgress" } });
  progress("渲染 25%");
  await see(expanded).toContainText("渲染 25%");
  progress("渲染 80%");
  const taskRow = second.locator(".thread-activity-row-title").filter({ hasText: "render" });
  await see(taskRow).toHaveText([/渲染 80%/]);
  await see(second).not.toContainText("渲染 25%");
  emit({ ...mcp, phase: "finished", native: { ...item, status: "completed" } });
  progress("迟到的进度");
  await see(taskRow).not.toContainText("渲染 80%");
  await see(second).not.toContainText("迟到的进度");
  run!.status = "completed"; run!.answer = "自然完成回复";
  await see(second).toHaveAttribute("aria-label","已完成");
  await see(second.locator("xpath=ancestor::article")).toHaveAttribute("tabindex","0",{timeout:12000});
  await see(expanded).toHaveAttribute("aria-expanded","true");
  expect(await second.evaluate(element => element === (window as unknown as {auditRun:Element}).auditRun)).toBe(true);
  expect(starts).toBe(2); expect(errors).toEqual([]);
});

it("retains delivered history while a sleeping Host is unavailable, without polling or flashing loading states", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = session(cleanup);
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  let reads = 0;
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: "completed", runs: [{claimId: "old-claim", runId: "old-run", phase: "finished"}] }));
  ledger.ask("old-turn", "历史问题", "running");
  ledger.reply("old-turn", "已经交付的历史回复\n\n4. 第四步\n5. 第五步");
  ledger.turn("old-turn", "completed");
  await page.route("**/communication/runs/**", route => { reads++; return route.fulfill({status: 409, json: {error: "environment_not_ready"}}); });
  await page.clock.install();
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
  await page.clock.runFor(3500);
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
  await page.clock.runFor(3500);
  expect(reads).toBe(afterWake);
  await see(surface).not.toContainText("正在读取执行过程");
});

it("shows a reply streamed during a running task once, and keeps later unrelated replies", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = session(cleanup);
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  let status = "running";
  const ledger = await fakeLedger(page, f.agent.id, () => ({ state: status, runs: [{claimId: "live-claim", runId: "live-run", phase: status === "running" ? "running" : "finished"}] }));
  ledger.ask("live-turn", "流式问题", "running");
  // The reply is stored while its turn still runs.
  ledger.reply("live-turn", "流式回复的第一段", false);
  await page.route("**/communication/runs/**", route => route.fulfill({status: 409, json: {error: "environment_not_ready"}}));
  await page.clock.install();
  await signIn(page, f.base);
  const stream = page.locator(".room-chat-stream");
  await see(page.locator(".mau-run")).toContainText("流式回复的第一段");
  await page.clock.runFor(3500);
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
});

it("paints finished history once: no plain-message flash, no loading state, all pages before display, no re-read on return", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = session(cleanup);
  const page = await instance.newPage({ viewport: { width: 1200, height: 900 }, locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
  const runId = "paged-run";
  let reads = 0;
  // Record anything a user would see flash by while the conversation assembles.
  await page.addInitScript(() => {
    // The same reply must never be visible in both the message list and the run.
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
  const history = Promise.withResolvers<void>(), secondPage = Promise.withResolvers<void>();
  cleanup.push(history.resolve, secondPage.resolve);
  const ledger = await fakeLedger(page, f.agent.id, async () => { await history.promise;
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
    await secondPage.promise;
    return route.fulfill({ json: { events: [{ sequence: 2, event: tool("two", "echo 第二页", "第二页") }], cursor: 2, hasMore: false, historyTruncated: false, liveGap: false } });
  });
  await signIn(page, f.base);
  await see(page.locator(".room-chat-stream")).toContainText("分页的历史回复");
  history.resolve();
  const surface = page.locator(".mau-run");
  await see(surface).toContainText("分页的历史回复");
  await see(surface).toHaveAttribute("aria-label", "已完成");
  expect(reads).toBe(0);
  await surface.getByRole("button", {name: "执行过程 · 2 次工具调用"}).click();
  await see.poll(() => reads).toBe(3);
  await see(surface).not.toContainText("echo 第一页");
  secondPage.resolve();
  await see(surface).toContainText("已运行 2 条命令");
  // The collapsed process row only ever reads as a placeholder or the complete summary.
  expect(await page.evaluate(() => (window as unknown as { seen: unknown }).seen)).toEqual({ doubled: false, loading: false, summaries: ["执行过程 · 2 次工具调用"] });
  const toggle = surface.getByRole("button", {name: "执行过程 · 2 次工具调用"});
  await see(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await toggle.click();
  // The finished run is not read again.
  await see(toggle).toHaveAttribute("aria-expanded", "true");
  expect(reads).toBe(3);
});

it("recovers progress in place, keeps the committed cursor and separates stop, refresh and terminal delivery", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const instance = session(cleanup);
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
});

it("stops an invalid first read after one rebuild and recovers manually without a process row", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const browser = session(cleanup);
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
  await page.clock.install();
  await signIn(page, f.base);
  const surface = page.locator(".mau-run");
  await see(surface).toContainText("执行进度数据异常");
  await see(surface.locator(".mau-action")).toHaveCount(0);
  await see(surface.getByRole("button", { name: "立即刷新" })).toBeEnabled();
  await page.clock.runFor(1600);
  expect(reads).toEqual(["0", "0"]);
  invalid = false;
  await surface.getByRole("button", { name: "立即刷新" }).click();
  await see(surface).toHaveAttribute("aria-label", "正在执行");
  await see(surface.locator(".mau-action")).toHaveCount(1);
});
