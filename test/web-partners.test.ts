import * as probes from "../src/cli/preflight.js";
import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, expect as see, type Page } from "@playwright/test";
import { newIdempotencyKey } from "../web/src/api/ledger";
import { alice } from "./fixtures/mau.js";
import { partnersFixture, type PartnersFixture } from "./fixtures/partners.js";
import { openPartnerTurn, partnerConversations, tripAnswer, tripMessage, visaQuestion } from "./fixtures/partner-console.js";

// Browser acceptance of partners working together, in the built console: what they send each other in the
// conversations, the partners tool in a run's activity, a partner's request for approval, dismissing, and the kernel
// a partner runs on.
const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function browser(f: PartnersFixture, locale = "zh-CN") {
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const context = await instance.newContext({ locale, reducedMotion: "reduce", viewport: { width: 1200, height: 900 }, extraHTTPHeaders: f.edgeHeaders() });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors };
}
const chip = (page: Page, agentId: string) => page.locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
const openChat = async (page: Page, f: PartnersFixture, agentId: string) => {
  await page.goto(f.base + "?agent=" + encodeURIComponent(agentId));
  await see(chip(page, agentId)).toHaveAttribute("aria-current", "true");
};

it.skipIf(!built)("changes permission mode in place and keeps the transcript", async () => {
  const f = await partnersFixture(cleanup, { webRoot, runtimes: { personal: { permissionModes: ["ask", "auto", "bypass"] } } });
  const set = await f.api(`/agents/${f.agent.id}`, { permissionMode: "bypass" }, "alice", undefined, "PATCH");
  expect(set.status).toBe(200);
  f.respond(async () => "Retained reply");
  await f.say(f.agent.id, "First message");
  await f.until(async () => (await f.answers(f.agent.id)).includes("Retained reply"), "reply");
  const { page } = await browser(f);
  await openChat(page, f, f.agent.id);
  const header = page.locator(".room-header-actions");
  await see(header.getByRole("button", { name: "搜索聊天记录" })).toBeVisible();
  await see(header.getByRole("combobox", { name: "权限模式" })).toHaveCount(0);
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${f.agent.id}"]`).click();
  await profileTab(page, "配置");
  const mode = profile(page).getByRole("combobox", { name: "权限模式" });
  await mode.click();
  await see(page.getByRole("option")).toHaveText(["按需询问", "自动审批", "跳过审批"]);
  await page.getByRole("option", { name: "自动审批", exact: true }).click();
  await see(page.getByRole("dialog", { name: /开始新内核会话/ })).toHaveCount(0);
  await see(mode).toHaveText("自动审批");
  expect((await f.api(`/agents/${f.agent.id}`)).data.permissionMode).toBe("auto");
  await see(page.getByText("Retained reply", { exact: true }).first()).toBeVisible();
}, 60_000);

const profile = (page: Page) => page.getByRole("complementary", { name: "伙伴资料" });
const profileTab = (page: Page, name: string) => profile(page).getByRole("group", { name: "伙伴资料分类" }).getByRole("button", { name, exact: true }).click();
const roster = (page: Page) => page.getByRole("complementary", { name: "全部对话" });
const notices = (page: Page) => page.getByRole("region", { name: "通知" });
/** Router's work sessions of a partner, for recording an input or a request as an earlier release did: without `display`. */
const workSessions = async (f: PartnersFixture, agentId: string) => (await f.service.runtime(agentId)).extension!.sessions!;
const grants = { feishu: false, connectedApps: { connections: [] } };

it.skipIf(!built)("shows a delivered reply while the last Host poll fails and another partner starts the next turn", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const end = f.hold();
  await f.say(f.agent.id, "请让同伴确认");
  const first = await f.turnOf(f.agent.id);
  await first.call("partners", { recruit: { name: "notes", duty: "核对笔记" } });
  await first.call("partners", { message: { to: "notes", text: "请核对笔记" } });
  const notes = await f.turnOf(f.partner("notes").id);
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const runs = page.locator(".room-chat-stream .mau-run");
  await see(runs.first()).toHaveAttribute("aria-label", "正在执行");
  const claim = await runs.first().getAttribute("data-run-id");
  // Keep the cached running snapshot even after the ledger reports completion.
  await page.route(`**/communication/runs/${claim}`, route => route.fulfill({ status: 503, json: { error: "request_failed" } }));
  await page.waitForResponse(response => response.url().endsWith("/runs/" + claim) && response.status() === 503);
  end(first, "已请同伴核对。");
  await see(runs.first()).toContainText("已请同伴核对。");
  end(notes, "核对完成。");
  const next = await f.turnOf(f.agent.id, 1);
  await see(runs.nth(1)).toHaveAttribute("aria-label", "正在执行");
  await see(runs.first()).toHaveAttribute("aria-label", "已完成");
  await see(runs.first()).toContainText("已请同伴核对。");
  end(next, "同伴已确认。");
  await see(runs.nth(1)).toContainText("同伴已确认。");
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("shows what partners send each other as their own words, and the partners tool as readable activity", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const stream = page.locator(".room-chat-stream");
  // In the sender's conversation the results are the first steps of the reply they started, not messages of
  // their own: the conversation is the owner and this partner.
  const blocks = stream.locator(`article[data-room-message-id*=":"]`).filter({ has: page.locator(".room-chat-author-link") });
  await see(blocks).toHaveCount(0);
  const answered = stream.locator("article.from-agent", { hasText: "签证那边 visa 没有查成" });
  // It follows helper's own reply, so it continues under the same figure and name.
  await see(answered).toHaveAttribute("data-continued", "true");
  const answeredSummary = answered.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle").last();
  await see(answeredSummary).toHaveText("收到 korea-trip 的回复 · 收到 visa 的回复");
  await answeredSummary.click();
  const results = answered.locator(".room-run-group--incoming .thread-activity-row");
  await see(results.locator(".thread-activity-row-title")).toHaveText(["收到 korea-trip 的回复", "收到 visa 的回复"]);
  const [booked, failed] = [results.nth(0), results.nth(1)];
  // Each row stands under its partner's figure, and is its title alone until its answer is opened.
  await see(booked.locator(".agent-pixel-avatar")).toBeVisible();
  await see(booked.locator(".thread-activity-row-message")).toHaveCount(0);
  await see(booked.locator(".thread-activity-row-detail")).toHaveCount(0);
  await booked.getByRole("button", { name: "回复原文" }).click();
  await see(booked.locator(".thread-activity-row-message strong")).toHaveText("明洞站前酒店");
  await see(booked.locator(".thread-activity-row-message li")).toHaveCount(2);
  await booked.getByRole("button", { name: "回复原文" }).click();
  await see(booked.locator(".thread-activity-row-message")).toHaveCount(0);
  // A result that is not completed says so, in words, and has nothing to open.
  await see(failed.locator(".thread-activity-row-detail")).toHaveText("没有完成");
  // A reason the console has no sentence for stays behind the status, not in the conversation.
  await see(failed.locator(".thread-activity-row-detail")).toHaveAttribute("title", "kernel_stopped");
  await see(failed.getByRole("button", { name: "回复原文" })).toHaveCount(0);
  // They are not the owner's bubbles and not system lines, and the lines Mau writes for the model are not shown.
  await see(stream.locator(".room-chat-message.from-user")).toHaveCount(1);
  await see(stream.locator(".room-chat-message.from-user")).toContainText("帮我安排十月去首尔的行程");
  await see(stream.locator(".room-chat-system")).toHaveCount(0);
  for (const fixed of ["Partner results", "delivered by the system", "Sent to:", "----- answer", "Result 1 of 2", "Your message (", "Status:"])
    await see(stream).not.toContainText(fixed);
  // The reply helper gave the owner after the results follows them.
  await see(stream).toContainText("签证那边 visa 没有查成");

  // The partners tool in the run's process: one readable line per action, the partner's name leading to it.
  const run = page.locator(".mau-run").first();
  const summary = run.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  // Older Router versions omit the count. The detailed actions still load on demand.
  await see(summary).toHaveText(/^执行过程(?: · 6 次工具调用)?$/);
  const initialSummary = await summary.innerText();
  await summary.click();
  await see(run.locator(".thread-activity-row").first()).toBeVisible();
  await see(summary).toHaveText(initialSummary);
  // The steps are the rows of the opened line itself: nothing stands between it and them.
  await see(run.locator(".thread-activity-toggle")).toHaveCount(0);
  const rows = run.locator(".thread-activity-row");
  await see(rows.locator(".thread-activity-row-title")).toHaveText(["查看了伙伴名单", "招募了 korea-trip", "转给 korea-trip", "招募了 visa", "转给 visa", "没能转给 flights"]);
  // A row about a partner stands under that partner's figure and is its title alone.
  await see(rows.nth(1).locator(".thread-activity-row-icon .agent-pixel-avatar")).toBeVisible();
  await see(rows.nth(1).locator(".thread-activity-row-detail")).toHaveCount(0);
  await see(rows.nth(5).getByRole("alert")).toHaveText("找不到这个伙伴。");
  await see(rows.nth(5)).not.toContainText("partner_not_found");
  // A name nobody has is text; a partner's name is a link.
  await see(rows.nth(5).locator("[data-partner]")).toHaveCount(0);
  // What the partner was told opens from the chevron beside the title, as it was written.
  await rows.nth(2).getByRole("button", { name: "消息原文" }).click();
  await see(rows.nth(2).locator(".thread-activity-row-message")).toContainText("订 10 月 3 日到 6 日首尔的酒店");
  await rows.nth(2).getByRole("button", { name: "消息原文" }).click();
  await see(rows.nth(2).locator(".thread-activity-row-message")).toHaveCount(0);
  // A roster lookup carries no user-facing message.
  await see(rows.nth(0).getByRole("button", { name: "参数与结果" })).toHaveCount(0);
  await rows.nth(1).locator('[data-partner="korea-trip"]').click();

  // In the receiving partner's conversation the work is one line under the sender's figure, which opens its thread.
  // There the message stands as the sender wrote it, and nothing of what was written for the model.
  await see(chip(page, scene.trip.id)).toHaveAttribute("aria-current", "true");
  const received = stream.locator("article.from-agent").first();
  await see(received.locator(".room-chat-author")).toContainText("helper");
  await see(received.locator(".mau-thread-entry strong")).toHaveText(tripMessage.split("\n")[0]!);
  await received.locator(".mau-thread-entry").click();
  const asked = stream.locator("article.from-agent").first();
  await see(asked.locator(".room-chat-author")).toContainText("helper");
  await see(asked).toContainText(tripMessage.split("\n")[0]!);
  await see(stream.locator(".room-chat-message.from-user")).toHaveCount(0);
  await see(stream.locator(".room-chat-system")).toHaveCount(0);
  for (const fixed of ["Partner message", "How this turn works", "Everything below this line", "Intent:", "authorization"])
    await see(stream).not.toContainText(fixed);
  await see(stream).toContainText("明洞站前酒店");
  // The sender's name and figure lead back to the conversation with it.
  await asked.getByRole("button", { name: "helper", exact: true }).click();
  await see(chip(page, f.agent.id)).toHaveAttribute("aria-current", "true");
  await answeredSummary.click();
  await results.nth(1).locator('[data-partner="visa"]').click();
  await see(chip(page, scene.visa.id)).toHaveAttribute("aria-current", "true");
  // Work that did not finish is one line under the sender's figure too; what was asked is read in its thread.
  const unanswered = stream.locator("article.from-agent").first();
  await see(unanswered.locator(".room-chat-author")).toContainText("helper");
  await see(unanswered.locator(".mau-thread-entry-title strong")).toHaveText(visaQuestion);
  await unanswered.locator(".mau-thread-entry").click();
  await see(page.locator("[data-thread-page] .room-chat-stream article.from-agent").first()).toContainText(visaQuestion);
  await page.locator("[data-thread-page]").getByRole("button", { name: "回到对话", exact: true }).click();

  // A second round: messaging asynchronously and dismissing.
  const before = f.turns.length;
  await f.say(f.agent.id, "再问一下 korea-trip 酒店能不能加床，visa 不用了");
  const turn = await f.until(() => f.turns.slice(before).find((item) => item.agentId === f.agent.id), "second owner turn");
  await turn.call("partners", { message: { to: "korea-trip", text: "酒店能加床吗？" } });
  await turn.call("partners", { dismiss: { name: "visa" } });
  scene.end(turn, "已经问了 korea-trip，visa 已经解散。");
  scene.end(await f.until(() => f.turns.slice(before).find((item) => item.agentId === scene.trip.id), "asked turn"), "可以，加床每晚 150 元。");
  const back2 = await f.until(() => f.turns.slice(before).find((item) => item.agentId === f.agent.id && item.delivered?.results), "second reply");
  scene.end(back2, "korea-trip 说可以加床，每晚 150 元。");
  await chip(page, f.agent.id).click();
  await see(chip(page, f.agent.id)).toHaveAttribute("aria-current", "true");
  const second = page.locator(".mau-run").nth(2);
  await see(second).toContainText("visa 已经解散");
  await second.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle").click();
  const titles = second.locator(".thread-activity-row-title");
  await see(titles.first()).toHaveText("转给 korea-trip");
  await see(titles.last()).toHaveText("解散了 visa");
  expect(tripAnswer).toContain("明洞站前酒店");
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("shows the entire long answer and keeps partner rows compact during and after replies", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const end = f.hold();
  await f.say(f.agent.id, "让 notes 把读书笔记抄一遍");
  const turn = await f.turnOf(f.agent.id);
  await turn.call("partners", { recruit: { name: "notes", duty: "整理读书笔记" } });
  const sent = await turn.call("partners", { message: { to: "notes", text: "把读书笔记全部抄一遍。" } });
  const notes = f.partner("notes");
  // Exercise a handover well over the former byte limit.
  end(await f.turnOf(notes.id), "字".repeat(20_000));
  await f.until(() => f.record(sent.messageId as string).status === "settled", "settled");
  end(turn, "已经交给 notes。");
  const back = await f.turnOf(f.agent.id, 1);
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const stream = page.locator(".room-chat-stream");
  // The result is the first step of the reply it started, there before the reply has done anything.
  const reply = stream.locator("article.from-agent").last().locator(".og-disclosure--room-run");
  await see(reply.locator("> .og-disclosure-row > .og-disclosure-toggle")).toHaveText("收到 notes 的回复 · 正在执行");
  await reply.locator("> .og-disclosure-row > .og-disclosure-toggle").click();
  const result = reply.locator(".room-run-group--incoming .thread-activity-row");
  await see(result.locator(".thread-activity-row-title")).toHaveText("收到 notes 的回复");
  await result.getByRole("button", { name: "回复原文" }).click();
  await see(result.locator(".thread-activity-row-message")).toHaveText("字".repeat(20_000));

  // Neither a thread reply nor the running status adds a second line to a partner.
  if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
  const row = (agentId: string) => roster(page).locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
  await see(row(notes.id)).toHaveText("notes");
  await see(row(f.agent.id)).toHaveText("helper");
  await see(row(f.agent.id).locator(".agent-pixel-avatar")).toHaveAttribute("data-state", "working");
  end(back, "## **笔记**`抄好了`。[查看](https://example.com) `file_name`");
  await see(stream).toContainText("笔记抄好了");
  await see(row(f.agent.id)).toHaveText("helper");
  await see(row(f.agent.id).locator(".mau-roster-preview")).toHaveCount(0);

  // Inputs as an earlier release recorded them: only the text written for the model. All of it is shown, as it is,
  // under the partner that sent it; one that several partners' results came in has no partner to stand under.
  const sessions = await workSessions(f, f.agent.id), { sessionId } = sessions.openOwnerConversation();
  const earlier = (id: string, text: string, sender?: { kind: "agent"; id: string; name: string }) => sessions.submit({ eventId: id, sessionId, input: text, ...(sender ? { sender } : {}),
    admission: { kind: "delegation", owner: "@alice:example.test", agentId: f.agent.id, reference: id, toolGrants: grants } });
  const one = ["[Partner results: 1 result, delivered by the system]", 'From: partner "notes"', "Status: completed", "----- answer 9f8e7d -----", "**抄好了**，共 3 本。", "----- end of answer 9f8e7d -----"].join("\n");
  await earlier("earlier-results-1", one, { kind: "agent", id: notes.id, name: "notes" });
  end(await f.turnOf(f.agent.id, 2), "三本都抄好了。");
  const whole = stream.locator("article").filter({ hasText: "delivered by the system" });
  await see(whole).toHaveCount(1);
  await see(whole.locator(".room-chat-author")).toContainText("notes");
  await see(whole.locator(".room-chat-bubble")).toHaveText(one, { useInnerText: true });
  await see(whole.locator(".room-chat-bubble strong")).toHaveCount(0);
  await see(whole.locator(".room-chat-status")).toHaveCount(0);
  const several = "[Partner results: 2 results]\nResult 1 of 2\nResult 2 of 2";
  await earlier("earlier-results-2", several);
  end(await f.turnOf(f.agent.id, 3), "都收到了。");
  const unnamed = stream.locator("article").filter({ hasText: "Result 1 of 2" });
  await see(unnamed.locator(".room-chat-author")).toContainText("伙伴的回复");
  await see(unnamed.locator(".room-chat-bubble")).toHaveText(several, { useInnerText: true });
  await see(stream).toContainText("都收到了。");
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("a rule the Agent created waits as a card in its conversation, showing what will run, until the owner confirms it", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold();
  await f.say(f.agent.id, "每天早上汇总邮件");
  const turn = await f.turnOf(f.agent.id);
  const target = (await f.service.runtime(f.agent.id)).extension!.sessions!.openOwnerConversation().sessionId;
  await turn.call("proactive_work", { action: "create", rule: { name: "晨间邮件", goal: "汇总未读邮件。\n列出需要回复的。", targetSessionId: target,
    schedule: { type: "daily", at: "09:00" }, timeZone: "Asia/Shanghai", connections: [] } });
  end(turn, "已提交，等你确认。");
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const card = page.locator(".mau-ledger-card[data-card-source='product']");
  await see(card).toHaveAttribute("data-card-status", "pending");
  // The messages keep one line; the card above the composer says what will run.
  await see(card.locator(".room-run-waiting")).toHaveText("等待你回答 · 新建定时任务待确认");
  const asked = page.locator(".mau-question-dock .thread-question-card");
  await see(asked.locator(".thread-question-card-title")).toContainText("新建定时任务待确认");
  await see(asked.locator(".thread-question-card-description")).toHaveText(["名称：晨间邮件", "时间：每天 09:00（Asia/Shanghai）", "执行内容：汇总未读邮件。\n列出需要回复的。", "可读取的连接：无", "结果发送到：对话"].join("\n"));
  const docked = page.locator(".mau-question-dock .thread-question-docked");
  await see(docked.locator(".thread-question-option-label")).toHaveText(["确认并启用定时任务", "拒绝这个定时任务"]);
  await page.screenshot({ path: "/tmp/sec2-card.png" });
  expect(f.mau.proactive.list(alice)).toEqual([]);
  await docked.getByRole("button", { name: /确认并启用定时任务/ }).click();
  await see(card).toHaveAttribute("data-card-status", "approved");
  await see(docked).toHaveCount(0);
  await f.mau.proactive.tick();
  expect(f.mau.proactive.list(alice)).toMatchObject([{ name: "晨间邮件", status: "active" }]);
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("a partner's request for approval is a card in the sender's conversation that the owner answers once", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const open = await openPartnerTurn(f, scene);
  const { page, errors } = await browser(f);
  // The page can be kept from hearing that a card closed, as a tab that is behind would be.
  let behind = false;
  await page.routeWebSocket(/\/_agent-router\/v1\/web\/socket/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => { if (!(behind && typeof message === "string" && message.includes('"card.update"'))) socket.send(message); });
  });
  await openChat(page, f, f.agent.id);
  const request = (id: string, summary: string, deadlineAt?: string, input: unknown = { site: "https://booking.example", guests: 2 }) =>
    f.approval(open.message, { id: id.repeat(40), summary, connection: "trip-browser", arguments: input, ...(deadlineAt ? { deadlineAt } : {}) });
  const dock = page.locator('.mau-question-dock .thread-question-card[data-kind="approval"]');
  const log = page.locator(".mau-approval-log");
  const logItems = log.locator(".thread-activity-row");

  // Waiting: a pending approval is the one card above the composer; long parameters fold, Deny and Allow sit at its bottom right.
  const first = await request("a", "在 booking.example 提交改期表单", undefined, { site: "https://booking.example", guests: 2, notes: "全".repeat(5000) + "末尾" });
  await see(dock).toHaveCount(1);
  await see(dock.locator(".thread-question-card-title")).toContainText("korea-trip");
  await see(dock.locator(".thread-question-card-description")).toHaveCount(0);
  await see(dock.locator(".thread-question-card-title")).toContainText("在 booking.example 提交改期表单");
  await see(dock.locator("pre.pending-card-code")).toBeHidden();
  await dock.locator(".pending-card-body .og-disclosure-toggle").click();
  await see(dock.locator("pre.pending-card-code")).toContainText('"site": "https://booking.example"');
  await see(dock.locator("pre.pending-card-code")).toContainText("全".repeat(5000) + "末尾");
  await see(dock.locator(".pending-card-footer button")).toHaveText(["拒绝", "允许"]);
  // Nothing of it is in the messages but one line that brings it to the front.
  await see(page.locator(".room-message-stream .thread-question-card")).toHaveCount(0);
  // The partner that waits says so in the list, where its last message would be.
  if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
  await see(roster(page).locator(`[data-chat-key="agent:${scene.trip.id}"] .mau-roster-note`)).toHaveText("等待批准");
  await see(roster(page).locator(".mau-roster-note")).toHaveCount(1);
  // Allowed: the card goes, and the decision is a step of a process row, in the words of a step.
  await dock.getByRole("button", { name: "允许" }).click();
  await see(dock).toHaveCount(0);
  await see(log).toHaveCount(1);
  await log.locator(".og-disclosure-toggle").first().click();
  await see(logItems.first()).toContainText("已允许 · korea-trip");
  expect(await first.status()).toBe("approved");
  first.settle();

  // Refused. Long arguments are shown whole once unfolded.
  const second = await request("b", "给酒店发送确认邮件", undefined, { body: "x".repeat(600) });
  await see(dock).toHaveCount(1);
  await see(dock.locator("pre.pending-card-code")).toBeHidden();
  await dock.locator(".pending-card-body .og-disclosure-toggle").click();
  await see(dock.locator("pre.pending-card-code")).toContainText(`"body": "${"x".repeat(600)}"`);
  await dock.getByRole("button", { name: "拒绝" }).click();
  await see(dock).toHaveCount(0);
  expect(await second.status()).toBe("denied");
  second.settle();

  // Answered somewhere else first: the answer given here does not count, and the card says so in words.
  const third = await request("c", "取消原来的预订");
  await see(dock).toHaveCount(1);
  behind = true;
  const elsewhere = (await f.events(f.agent.id)).flatMap((event) => event.kind === "card" ? [event.card.cardId] : []).at(-1)!;
  expect(await f.web().answerCard(f.chat(f.agent.id), elsewhere, { idempotencyKey: newIdempotencyKey(), choiceId: "0" })).toMatchObject({ status: "accepted" });
  await dock.getByRole("button", { name: "拒绝" }).click();
  await see(dock).toContainText("已在其他地方回答。");
  await see(dock.locator(".pending-card-footer button")).toHaveCount(0);
  expect(await third.status()).toBe("approved");
  third.settle();
  behind = false;

  // Not answered in time, and withdrawn because the partner's call ended: both close and fold into the process disclosure.
  const fourth = await request("d", "预订接机服务", new Date(Date.now() + 1500).toISOString());
  await f.until(async () => await fourth.status() === "expired", "expired");
  fourth.settle();
  const fifth = await request("e", "购买旅行保险");
  await fifth.withdraw();
  fifth.settle();
  await page.reload();
  await see(dock).toHaveCount(0);
  await see(log).toHaveCount(1);
  await log.locator(".og-disclosure-toggle").first().click();
  await see(logItems).toHaveCount(5);
  // What ran opens from its row, whole.
  const detail = logItems.nth(0).locator(".thread-activity-row-toggle");
  await detail.click();
  await see(log.locator(".thread-activity-row-full-detail").first()).toContainText("全".repeat(5000) + "末尾");
  await detail.click();
  await see(logItems.nth(0)).toContainText("已允许");
  await see(logItems.nth(1)).toContainText("已拒绝");
  await see(logItems.nth(2)).toContainText("已允许");
  await see(logItems.nth(3)).toContainText("超时未确认");
  await see(logItems.nth(4)).toContainText("已停止");
  // A card that closes while it is in the dock disappears from the dock once expired.
  const sixth = await request("f", "预订机场大巴", new Date(Date.now() + 1500).toISOString());
  await see(dock).toHaveCount(1);
  await see(dock.locator(".pending-card-footer button")).toHaveCount(2);
  await f.until(async () => await sixth.status() === "expired", "expired on screen");
  await see(dock).toHaveCount(0);
  await see(logItems).toHaveCount(6);
  await see(logItems.nth(5)).toContainText("超时未确认");
  sixth.settle();
  // Nothing waits any more.
  if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
  await see(roster(page).locator(`[data-chat-key="agent:${scene.trip.id}"]`)).toBeVisible();
  await see(roster(page).locator(".mau-roster-note")).toHaveCount(0);
  // The partner's turn ends; its result comes back alone, as the first step of the reply it started.
  scene.end(open.work, "改好了，确认邮件没有发。"); scene.end(open.turn, "已经交给 korea-trip。");
  scene.end(await f.until(() => f.turns.find((item) => item.agentId === f.agent.id && item.text.includes("改好了，确认邮件没有发。")), "result turn"), "入住人改好了。");
  await page.keyboard.press("Escape");
  const returned = page.locator("article.from-agent", { hasText: "入住人改好了。" }).locator(".og-disclosure--room-run");
  await see(returned.locator("> .og-disclosure-row > .og-disclosure-toggle")).toHaveText("收到 korea-trip 的回复");
  await returned.locator("> .og-disclosure-row > .og-disclosure-toggle").click();
  await returned.getByRole("button", { name: "回复原文" }).click();
  await see(returned.locator(".thread-activity-row-message")).toHaveText("改好了，确认邮件没有发。");
  await see(page.locator(".room-chat-stream")).not.toContainText("Partner results");
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("a partner's request is worded in the interface's language from its members; multiple pending requests cycle in the bottom dock", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const trip = (await f.api("/agents", { name: "korea-trip", shareWith: f.agent.id })).data.agent as { id: string };
  f.hold();
  await f.say(f.agent.id, "Change the booking to two guests");
  const turn = await f.turnOf(f.agent.id);
  const sent = await turn.call("partners", { message: { to: "korea-trip", text: "Change the booking to two guests." } });
  await f.turnOf(trip.id);
  const asked = await f.approval(f.record(sent.messageId as string), { id: "a".repeat(40), summary: "Submit the change form on booking.example", connection: "trip-browser",
    arguments: { site: "https://booking.example", guests: 2 } });
  // A second pending request recorded without structured members: the dock still cycles to it and shows the server text & choices.
  (await workSessions(f, f.agent.id)).request({ eventId: "earlier-approval-1", kind: "approval", title: "伙伴「korea-trip」请求批准",
    text: "「korea-trip」在处理「helper」转来的消息时，需要你批准这个操作：\n发送确认邮件\n连接：trip-mail\n参数：{}",
    choices: [{ id: "allow", label: "批准这次操作" }, { id: "deny", label: "拒绝这次操作", style: "danger" }], expiresAt: new Date(Date.now() + 120_000).toISOString() });
  const { page, errors } = await browser(f, "en-US");
  await openChat(page, f, f.agent.id);
  const dock = page.locator('.mau-question-dock .thread-question-card[data-kind="approval"]');
  const queue = dock.locator(".pending-card-queue");
  await see(dock).toHaveCount(1);
  await see(queue).toHaveText("1 / 2");
  await see(dock.locator(".thread-question-card-title")).toContainText("korea-trip");
  await see(dock.locator(".thread-question-card-description")).toHaveCount(0);
  await see(dock.locator(".thread-question-card-title")).toContainText("Submit the change form on booking.example");
  await see(dock.locator(".pending-card-body .og-disclosure-toggle")).toHaveCount(0);
  await see(dock.locator("pre.pending-card-code")).toContainText('"site": "https://booking.example"');
  await see(dock.locator(".pending-card-footer button")).toHaveText(["Deny", "Allow"]);
  // Cycle right to the second request, worded the same way, then approve the first.
  await dock.getByRole("button", { name: "Next request" }).click();
  await see(queue).toHaveText("2 / 2");
  await see(dock.locator(".thread-question-card-title")).toContainText("需要你批准这个操作");
  await see(dock.locator(".pending-card-footer button")).toHaveText(["Deny", "Allow"]);
  await dock.getByRole("button", { name: "Previous request" }).click();
  await see(queue).toHaveText("1 / 2");
  await dock.getByRole("button", { name: "Allow", exact: true }).click();
  expect(await asked.status()).toBe("approved");
  // Approving item 1 brings the remaining request forward; the pager goes when one is left.
  await see(queue).toHaveCount(0);
  await dock.getByRole("button", { name: "Deny", exact: true }).click();
  await see(dock).toHaveCount(0);
  const log = page.locator(".mau-approval-log");
  await see(log).toHaveCount(1);
  await log.locator(".og-disclosure-toggle").first().click();
  await see(log.locator(".thread-activity-row").nth(0)).toContainText("Allowed");
  await see(log.locator(".thread-activity-row").nth(1)).toContainText("Declined");
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built).each([1200, 390])("removes a deleted partner from the current chat and other channels at %i px", async (width) => {
  const f = await partnersFixture(cleanup, { webRoot });
  const id = (await f.api("/agents", { name: "retiring", shareWith: f.agent.id })).data.agent.id;
  const kept = await f.web().openDm(f.agent.id), removed = await f.web().openDm(id);
  const channel = (dm: typeof kept) => ({ ...dm, kind: "observed", readOnly: true,
    chatId: `obs:${dm.agentIds[0]}:feishu:group:1234`, title: "feishu:group:1234" });
  const { page, errors } = await browser(f);
  await page.setViewportSize({ width, height: 900 });
  // Keep serving the pre-deletion index, including an external session for each partner.
  await page.route("**/_agent-router/v1/web/chats?*", route => route.fulfill({ json: {
    data: [removed, kept, channel(removed), channel(kept)], next: null,
  } }));
  await page.goto(f.base + "?agent=" + encodeURIComponent(id));
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${id}"]`).click();
  await profileTab(page, "配置");
  await profile(page).getByRole("button", { name: "删除伙伴", exact: true }).click();
  await page.getByRole("dialog", { name: "删除伙伴 retiring？" }).getByRole("button", { name: "删除伙伴", exact: true }).click();
  await see(notices(page)).toContainText("已删除 retiring");
  const checkList = async () => {
    await see(roster(page)).toBeVisible();
    await see(chip(page, id)).toHaveCount(0);
    await see(roster(page).getByRole("region", { name: "其他渠道" }).locator(".mau-roster-row"))
      .toHaveAttribute("data-chat-key", "chat:" + channel(kept).chatId);
    if (width > 900) await see(page.locator("button.mau-chat-title")).toHaveAttribute("data-chat-key", "agent:" + f.agent.id);
    else await see(page.locator("button.mau-chat-title")).toHaveCount(0);
  };
  await checkList();
  await page.reload();
  await checkList();
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("centers every figure in its button and keeps both outer columns inside the picker", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${f.agent.id}"]`).click();
  const trigger = profile(page).locator("[data-figure-choice]");
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await trigger.click();
    const grid = page.locator(".mau-figures"), items = grid.getByRole("menuitem");
    await see(grid.locator('[aria-current="true"]')).toHaveCount(1);
    const layout = await items.evaluateAll(buttons => {
      const grid = buttons[0]!.parentElement!;
      const bounds = grid.getBoundingClientRect();
      const rects = buttons.map(button => button.getBoundingClientRect());
      const centered = buttons.every((button, i) => {
        const icon = button.querySelector("svg")!.getBoundingClientRect(), box = rects[i]!;
        return Math.abs((icon.left + icon.right) - (box.left + box.right)) <= 1
          && Math.abs((icon.top + icon.bottom) - (box.top + box.bottom)) <= 1;
      });
      return { centered, left: rects[0]!.left - bounds.left, right: bounds.left + grid.clientWidth - rects[4]!.right,
        overflow: grid.scrollWidth - grid.clientWidth };
    });
    expect(layout.centered).toBe(true);
    expect(layout.overflow).toBe(0);
    expect(layout.left).toBeGreaterThanOrEqual(0);
    expect(Math.abs(layout.left - layout.right)).toBeLessThanOrEqual(1);
    await items.last().click();
    await see(grid).toHaveCount(0);
    await trigger.click();
    await see(items.last()).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("Escape");
  }
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("dismissed partners leave the roster and can be restored from Settings or their profile", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const long = "负责整理每周的读书笔记和待读清单，" + "把读过的书按主题归档并写一句话摘要，".repeat(9) + "月底汇总。";
  const notes = (await f.api("/agents", { name: "notes", shareWith: f.agent.id, duty: long.slice(0, 200) })).data.agent as { id: string };
  const { page, errors } = await browser(f);
  await openChat(page, f, scene.trip.id);
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${scene.trip.id}"]`).click();
  const card = profile(page);
  await see(card.getByRole("heading", { name: "korea-trip" })).toBeVisible();
  // The environment it runs in and who recruited it are information, each naming a partner that can be opened.
  const row = (title: string) => card.locator(".agent-list-row").filter({ has: page.locator(".agent-list-row-title", { hasText: new RegExp(`^${title}$`) }) });
  await see(row("共用环境")).toHaveCount(1);
  await see(row("共用环境")).not.toHaveAttribute("data-tone", "action");
  await see(row("共用环境").locator("button.agent-list-row-main")).toHaveCount(0);
  await see(row("共用环境").getByRole("button", { name: "helper", exact: true })).toBeVisible();
  await see(row("招募者").getByRole("button", { name: "helper", exact: true })).toBeVisible();
  // A short duty is shown whole.
  await see(card.locator(".agent-detail-hero button:not([data-figure-choice])")).toHaveCount(0);
  await profileTab(page, "配置");
  await see(row("共用环境").getByRole("button", { name: "helper", exact: true })).toBeVisible();
  await see(row("招募者")).toHaveCount(0);

  // Dismissing says in one sentence what it keeps, and is not the red, permanent deletion below it.
  await see(card.locator(".agent-list-row", { hasText: "解散伙伴" })).toHaveAttribute("data-tone", "action");
  await see(card.locator(".agent-list-row", { hasText: "删除伙伴" })).toHaveAttribute("data-tone", "danger");
  await card.getByRole("button", { name: "解散伙伴", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "解散 korea-trip？" });
  await see(dialog).toContainText("对话和记忆会保留。之后可在「设置 → 已解散伙伴」中恢复。");
  await dialog.getByRole("button", { name: "解散", exact: true }).click();
  await see(notices(page)).toContainText("已解散 korea-trip");
  await notices(page).getByRole("button", { name: "撤销", exact: true }).click();
  await see(card.locator(".mau-profile-state")).toHaveCount(0);
  await card.getByRole("button", { name: "解散伙伴", exact: true }).click();
  await dialog.getByRole("button", { name: "解散", exact: true }).click();
  await see(card.locator(".mau-profile-state")).toHaveText("已解散");
  await see(card.getByRole("button", { name: "恢复伙伴", exact: true })).toBeVisible();
  await see(card.getByRole("button", { name: "解散伙伴", exact: true })).toHaveCount(0);
  expect((await f.api(`/agents/${scene.trip.id}`)).data.dismissed).toEqual(expect.any(String));

  // A dismissed partner is absent even when searching. Restore from Settings without reloading.
  await card.getByRole("button", { name: "全部对话" }).click();
  const list = roster(page), partners = list.getByRole("region", { name: "伙伴" });
  await see(partners.locator("h3")).toContainText("伙伴 · 3");
  await see(list).not.toContainText("已解散");
  await list.getByPlaceholder("搜索").fill("korea");
  await see(list).toContainText("没有找到");
  await see(list).toContainText("在已解散伙伴中找到 1 个");
  await list.getByRole("button", { name: "去查看" }).click();
  await see(page).toHaveURL(/#\/settings\/dismissed$/);
  const settings = page.getByRole("dialog", { name: "设置" });
  await see(settings).toContainText("对话和记忆都还在，可随时恢复");
  await see(settings.locator(".mau-dismissed-detail")).toContainText(/负责韩国游.*· \d+月\d+日解散/);
  await see(settings.locator(".agent-list-row-title")).toHaveText(["korea-trip"]);
  await settings.getByRole("button", { name: "恢复 · korea-trip", exact: true }).click();
  await see(page.getByText("已恢复 korea-trip", { exact: true }).first()).toBeVisible();
  await see(settings).toContainText("没有已解散的伙伴");
  await see(settings).toContainText("解散的伙伴会出现在这里，可随时恢复。");
  await see(chip(page, scene.trip.id)).toBeVisible();
  await see(settings).toBeVisible();
  await settings.getByRole("button", { name: "关闭设置" }).click();
  await see(chip(page, scene.trip.id)).toBeVisible();
  await list.getByPlaceholder("搜索").fill("");
  await see(partners.locator("h3")).toContainText("伙伴 · 4");
  expect((await f.api(`/agents/${scene.trip.id}`)).data.dismissed).toBeNull();

  expect((await f.api(`/agents/${scene.visa.id}/dismiss`, {})).status).toBe(200);
  // Other settings leave it out too: the channels of each partner, and the partners that use a connection.
  await page.route("**/_mau/v1/connector-accounts**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/connector-accounts")) return route.fulfill({ json: { configured: true, data: [{ id: "work-gmail", kind: "google", label: "Gmail", state: "connected",
      verification: "oauth", scopes: [], assignedAgents: [f.agent.id, scene.trip.id, scene.visa.id], permission: "read-only" }] } });
    if (path.endsWith("/policy")) return route.fulfill({ status: 404, json: { error: "not_found" } });
    return route.fulfill({ json: { state: "connected", verification: "oauth", scopes: [] } });
  });
  await page.goto(f.base + "/#/settings/channels");
  await see(settings.locator(".agent-settings-section h3")).toHaveText(["helper", "korea-trip", "notes"]);
  await settings.getByRole("button", { name: "连接器", exact: true }).click();
  await settings.getByRole("button", { name: "Gmail", exact: true }).click();
  const grants = settings.locator(".agent-settings-section", { hasText: "使用此连接的伙伴" });
  await see(grants.locator(".agent-list-row-title")).toHaveText(["helper", "korea-trip", "notes"]);
  await see(grants.getByRole("switch", { name: "helper" })).toBeChecked();
  await see(grants.getByRole("switch", { name: "korea-trip" })).toBeChecked();
  await see(grants.getByRole("switch", { name: "notes" })).not.toBeChecked();
  await openChat(page, f, f.agent.id);
  await see(chip(page, scene.trip.id)).toBeVisible();
  await see(chip(page, scene.visa.id)).toHaveCount(0);
  // A direct link still opens its conversation even though the roster has no row for it.
  await page.goto(f.base + "?agent=" + scene.visa.id);
  await see(page.locator(".room-chat-stream .mau-thread-entry")).toContainText("韩国旅游签证现在要多久能办下来？");
  // Restoring from the profile; a refusal of the server is said in words.
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${scene.visa.id}"]`).click();
  await see(card.locator(".mau-profile-state")).toHaveText("已解散");
  await profileTab(page, "配置");
  const gone = await fetch(`${f.base}/_mau/v1/agents/${scene.visa.id}`, { method: "DELETE", headers: { authorization: "Bearer alice" } });
  expect(gone.status).toBe(204);
  await card.getByRole("button", { name: "恢复伙伴", exact: true }).click();
  await see(notices(page)).toContainText("找不到这个伙伴。");
  await see(notices(page)).not.toContainText("agent_not_found");

  // A duty longer than three lines is folded until it is opened.
  await openChat(page, f, notes.id);
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${notes.id}"]`).click();
  const hero = card.locator(".agent-detail-hero"), duty = hero.locator("p");
  await see(duty).toHaveAttribute("data-clamped", "");
  const lines = () => duty.evaluate((element) => Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)));
  expect(await lines()).toBe(3);
  await hero.getByRole("button", { name: "展开", exact: true }).click();
  expect(await lines()).toBeGreaterThan(3);
  await see(duty).toHaveText(long.slice(0, 200));
  await hero.getByRole("button", { name: "收起", exact: true }).click();
  expect(await lines()).toBe(3);
  // A partner the owner made has no recruiter to name.
  await see(row("招募者")).toHaveCount(0);
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("a partner sharing an environment that offers several kernels is put on the one the owner chooses, and its profile shows its own", async () => {
  // The fixture's environment (helper, on codex) also offers claude; the Host does not have that runtime available at first.
  const claude: Record<string, unknown> = { kernel: "claude", model: "claude-main", capabilities: { features: { "input.nativeItems": { status: "unsupported" } } }, available: false };
  const f = await partnersFixture(cleanup, { webRoot, runtimes: { claude }, profile: { otherKernels: [{ kernel: "claude", runtimeId: "claude" }] } });
  f.discovery("claude", { id: "claude", kernel: "claude", model: "claude-main", effortSetting: "effort",
    modelOptions: [{ id: "claude-main", displayName: "Main", efforts: ["low", "high"] }, { id: "claude-small", displayName: "Small", efforts: ["low"] }] });
  const { page, errors } = await browser(f);
  const posted: unknown[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/_mau/v1/agents")) posted.push(request.postDataJSON()); });
  await openChat(page, f, f.agent.id);
  const dialog = page.getByRole("dialog", { name: "新建伙伴" });
  const sharing = async (name: string) => {
    if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
    await roster(page).getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
    await dialog.getByLabel("名称").fill(name);
    await dialog.getByRole("group", { name: "环境类型" }).getByRole("button", { name: "与伙伴共用", exact: true }).click();
    await see(dialog.getByRole("combobox", { name: "伙伴", exact: true })).toContainText("helper");
  };
  const kernel = dialog.getByRole("combobox", { name: "内核", exact: true });
  // The environment's main kernel is the choice until another is made.
  await sharing("writer");
  await see(kernel).toContainText("codex");
  await kernel.click();
  await see(page.getByRole("option")).toHaveText(["codex", "claude"]);
  await page.getByRole("option", { name: "claude", exact: true }).click();
  await see(kernel).toContainText("claude");
  // The kernel is offered, but its runtime is not available in the environment now: said in words, nothing created.
  await dialog.getByRole("button", { name: "创建" }).click();
  await see(dialog.getByRole("alert")).toHaveText("所选内核的运行时现在在这个环境里不可用，请换一个内核或稍后再试。");
  delete claude.available;
  await dialog.getByRole("button", { name: "创建" }).click();
  await see(dialog).toHaveCount(0);
  const writer = await f.until(() => f.partner("writer"), "writer created");
  await see(chip(page, writer.id)).toHaveAttribute("aria-current", "true");
  // Its profile shows the kernel it runs on, and the models of that kernel; the partner that has the environment keeps its own.
  const card = profile(page), row = (title: string) => card.locator(".agent-list-row").filter({ has: page.locator(".agent-list-row-title", { hasText: new RegExp(`^${title}$`) }) });
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${writer.id}"]`).click();
  await profileTab(page, "配置");
  await see(row("内核").locator(".mau-profile-value")).toHaveText("claude");
  await see(card.getByRole("combobox", { name: "模型", exact: true })).toContainText("Main");
  await card.getByRole("combobox", { name: "模型", exact: true }).click();
  await see(page.getByRole("option")).toHaveText(["Main", "Small"]);
  await page.keyboard.press("Escape");
  await row("共用环境").getByRole("button", { name: "helper", exact: true }).click();
  await see(card.getByRole("heading", { name: "helper" })).toBeVisible();
  await profileTab(page, "配置");
  await see(row("内核").locator(".mau-profile-value")).toHaveText("codex");
  await see(card.getByRole("combobox", { name: "模型", exact: true })).toContainText("Large");
  await page.keyboard.press("Escape");
  // The main kernel is not named in the request.
  await sharing("clerk");
  await see(kernel).toContainText("codex");
  await dialog.getByRole("button", { name: "创建" }).click();
  await see(dialog).toHaveCount(0);
  expect(posted).toEqual([{ name: "writer", shareWith: f.agent.id, kernel: "claude", permissionMode: "default" }, { name: "writer", shareWith: f.agent.id, kernel: "claude", permissionMode: "default" }, { name: "clerk", shareWith: f.agent.id, permissionMode: "default" }]);
  const kernelOf = async (name: string) => (await f.api(`/agents/${f.partner(name).id}`)).data.kernel;
  expect([await kernelOf("helper"), await kernelOf("writer"), await kernelOf("clerk")]).toEqual(["codex", "claude", "codex"]);
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("the English console calls them partners, in conversations, activity and the profile", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const { page, errors } = await browser(f, "en-US");
  await openChat(page, f, f.agent.id);
  const run = page.locator(".mau-run").first();
  const summary = run.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
  await see(summary).toHaveText(/^Process(?: · 6 tool calls)?$/);
  const initialSummary = await summary.innerText();
  await summary.click();
  await see(run.locator(".thread-activity-row").first()).toBeVisible();
  await see(summary).toHaveText(initialSummary);
  await see(run.locator(".thread-activity-row-title")).toHaveText(["Looked at the partners", "Recruited korea-trip", "Passed it to korea-trip", "Recruited visa", "Passed it to visa", "Could not pass it to flights"]);
  await see(run.getByRole("alert")).toHaveText("Partner not found.");
  const answered = page.locator("article.from-agent").last().locator(".og-disclosure--room-run");
  await see(answered.locator("> .og-disclosure-row > .og-disclosure-toggle")).toHaveText("Reply from korea-trip · Reply from visa");
  await answered.locator("> .og-disclosure-row > .og-disclosure-toggle").click();
  const results = answered.locator(".room-run-group--incoming .thread-activity-row");
  await see(results.nth(1).locator(".thread-activity-row-detail")).toContainText("Not completed");
  await see(results.nth(0).getByRole("button", { name: "The reply" })).toBeVisible();
  await results.nth(0).locator('[data-partner="korea-trip"]').click();
  await see(chip(page, scene.trip.id)).toHaveAttribute("aria-current", "true");
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${scene.trip.id}"]`).click();
  const card = page.getByRole("complementary", { name: "Partner profile" });
  await see(card.locator(".agent-list-row-title")).toContainText(["Shared environment", "Recruited by"]);
  await card.getByRole("group", { name: "Profile sections" }).getByRole("button", { name: "Configuration", exact: true }).click();
  await see(card.getByRole("button", { name: "Dismiss partner", exact: true })).toBeVisible();
  await see(card.getByRole("button", { name: "Delete partner", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Dismiss partner", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dismiss korea-trip?" });
  await see(dialog).toContainText("Its conversation and memory are kept. You can restore it in Settings → Dismissed partners.");
  await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
  await see(card.getByRole("button", { name: "Restore partner", exact: true })).toBeVisible();
  await card.getByRole("button", { name: "All conversations" }).click();
  const partners = page.getByRole("complementary", { name: "All conversations" }).getByRole("region", { name: "Partners" });
  await see(partners.locator("h3")).toContainText("Partners · 2");
  await see(partners.getByRole("button", { name: "New", exact: true })).toBeVisible();
  await see(partners).not.toContainText("Dismissed");
  await see(page.locator("body")).not.toContainText(/\bagents?\b/i);
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("confirms a native kernel change and keeps the transcript", async () => {
  const f = await partnersFixture(cleanup,{ webRoot, runtimes:{claude:{kernel:"claude"}},
    profile:{otherKernels:[{kernel:"claude",runtimeId:"claude"}]} });
  f.mau.environments.options.execution="native";
  vi.spyOn(probes,"installedKernels").mockResolvedValue({commands:{claude:"/claude"}} as never);
  vi.spyOn(probes,"probeLogin").mockResolvedValue("authenticated");
  f.respond(async()=>"Saved reply");
  await f.say(f.agent.id,"Keep this");
  await f.until(async()=> (await f.answers(f.agent.id)).includes("Saved reply"),"reply");
  const {page}=await browser(f);
  const actions: unknown[] = [];
  await page.route("**/starter-teams/login", route => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({json:{opened:true}});
  });
  await page.route("**/kernels*",route=>route.fulfill({json:{canOpenTerminal:true,kernels:[
    {kernel:"agy",installed:true,auth:"unauthenticated"},
    {kernel:"claude",installed:true,auth:"authenticated"},{kernel:"codex",installed:true,auth:"checking"},
    {kernel:"pi",installed:true,auth:"unauthenticated"},
    {kernel:"hermes",installed:false,auth:"unknown",installCommand:"curl -fsSL https://hermesagent.com/install.sh | bash"},
    {kernel:"opencode",installed:true,auth:"unauthenticated"},
  ]}}));
  await openChat(page,f,f.agent.id);
  await page.locator('button.mau-chat-title[data-chat-key="agent:'+f.agent.id+'"]').click();
  await profileTab(page,"配置");
  const choice = profile(page).getByRole("combobox",{name:"内核",exact:true});
  await choice.click();
  const popup = page.locator(".agent-select-popup"), options = popup.getByRole("option");
  await see(options).toHaveCount(6);
  await see(options.nth(1)).toHaveText("codex");
  await see(options.nth(1)).toHaveAttribute("aria-selected","true");
  await see(options.nth(1)).toBeEnabled();
  await see(popup.getByRole("separator")).toHaveCount(1);
  expect(await options.evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))).toEqual(Array(6).fill(32));
  for (const [kernel, command] of [["pi","pi"], ["hermes","curl -fsSL https://hermesagent.com/install.sh | bash"], ["opencode","opencode auth login"]]) {
    const install = kernel === "hermes";
    await options.filter({hasText:kernel}).getByText(install ? "去安装 ↗" : "去登录 ↗").click();
    const dialog = page.locator(".mau-onb-login");
    await see(dialog.locator("code")).toHaveText(command);
    await dialog.getByRole("button", {name:install ? "打开终端安装" : "打开终端登录"}).click();
    await see(dialog).toHaveCount(0);
    expect(actions.at(-1)).toEqual(install ? {kernel,install:true} : {kernel});
    await see(choice).toHaveText("codex");
    expect(f.mau.environments.kernel(f.agent.id)).toBe("codex");
    await choice.click();
  }
  await page.getByRole("option",{name:"claude"}).click();
  await see(page.getByRole("dialog")).toContainText("主对话和已有话题");
  await page.getByRole("button",{name:"确认切换"}).click();
  await see(choice).toHaveText("claude");
  expect(f.mau.environments.kernel(f.agent.id)).toBe("claude");
  await see(page.getByText("Saved reply",{exact:true}).first()).toBeVisible();
},30000);
