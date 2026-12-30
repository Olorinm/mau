import { see, session } from "./session.js";
import { afterEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { type Page } from "@playwright/test";
import { newIdempotencyKey } from "../../web/src/api/ledger";
import { partnersFixture, type PartnersFixture } from "../fixtures/partners.js";
import { openPartnerTurn, partnerConversations } from "../fixtures/partner-console.js";

// Browser acceptance of partners working together, in the built console: what they send each other in the
// conversations, the partners tool in a run's activity, a partner's request for approval, dismissing, and the kernel
// a partner runs on.
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function browser(f: PartnersFixture, locale = "zh-CN") {
  const instance = session(cleanup);
  const context = await instance.newContext({ locale, reducedMotion: "reduce", viewport: { width: 1200, height: 900 }, extraHTTPHeaders: f.edgeHeaders() });
  const page = await context.newPage();
  const errors: string[] = [];
  context.on("weberror", (event) => errors.push(event.error().message));
  return { page, errors };
}
const chip = (page: Page, agentId: string) => page.locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
const openChat = async (page: Page, f: PartnersFixture, agentId: string) => {
  await page.goto(f.base + "?agent=" + encodeURIComponent(agentId));
  await see(chip(page, agentId)).toHaveAttribute("aria-current", "true");
};

const profile = (page: Page) => page.getByRole("complementary", { name: "伙伴资料" });
const profileTab = (page: Page, name: string) => profile(page).getByRole("group", { name: "伙伴资料分类" }).getByRole("button", { name, exact: true }).click();
const roster = (page: Page) => page.getByRole("complementary", { name: "全部对话" });
const notices = (page: Page) => page.getByRole("region", { name: "通知" });
/** Router's work sessions of a partner, for recording an input or a request as an earlier release did: without `display`. */

it("a partner's request for approval is a card in the sender's conversation that the owner answers once", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const open = await openPartnerTurn(f, scene);
  const { page, errors } = await browser(f);
  page.context().on("response", response => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400 && path.includes("/communication/runs/")) errors.push(`${response.status()} ${path}`);
  });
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
  const approval = '.mau-question-dock .thread-question-card[data-kind="approval"]';
  const dock = page.locator(approval);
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
  await see(dock).toHaveCount(0);
  // Load persisted history in a fresh tab. Reloading the live tab can interrupt the next
  // polling response even when no request was in flight at the last check.
  const history = await page.context().newPage();
  await openChat(history, f, f.agent.id);
  const restored = history.locator(".mau-approval-log");
  const items = restored.locator(".thread-activity-row");
  await see(history.locator(approval)).toHaveCount(0);
  await see(restored).toHaveCount(1);
  await restored.locator(".og-disclosure-toggle").first().click();
  await see(items).toHaveCount(5);
  // What ran opens from its row, whole.
  const detail = items.nth(0).locator(".thread-activity-row-toggle");
  await detail.click();
  await see(restored.locator(".thread-activity-row-full-detail").first()).toContainText("全".repeat(5000) + "末尾");
  await detail.click();
  await see(items.nth(0)).toContainText("已允许");
  await see(items.nth(1)).toContainText("已拒绝");
  await see(items.nth(2)).toContainText("已允许");
  await see(items.nth(3)).toContainText("超时未确认");
  await see(items.nth(4)).toContainText("已停止");
  await page.bringToFront();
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

it("dismissed partners leave the roster and can be restored from Settings or their profile", async () => {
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
  await see(page.locator(".room-chat-stream .mau-thread-entry")).toContainText("帮我安排十月去首尔的行程，签证也确认一下");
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
