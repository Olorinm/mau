import { afterEach, expect, it } from "vitest";
import { chromium, expect as see, type Locator } from "@playwright/test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alice } from "./fixtures/mau.js";
import { partnersFixture } from "./fixtures/partners.js";

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function setup() {
  const f = await partnersFixture(cleanup, { webRoot });
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1280, height: 860 }, extraHTTPHeaders: f.edgeHeaders() });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const agentId = f.agent.id;
  return { f, agentId, page, errors, partner: page.locator('.mau-roster-row[data-chat-key="agent:' + agentId + '"]') };
}

it.skipIf(!built)("manages schedules across the task page, partner profile, conversation and thread", async () => {
  const { f, agentId, page, errors, partner } = await setup();
  f.respond(async () => "今天没有异常。");
  const other = await f.api("/proactive", { agentId, name: "Wrong target", goal: "Report", mode: "conversational",
    targetSessionId: "not-an-owner-session", timeZone: "Asia/Shanghai", schedule: { type: "daily", at: "09:00" } });
  expect(other).toMatchObject({ status: 403, data: { error: "invalid_schedule_target" } });
  expect(f.mau.proactive.list(alice)).toEqual([]);
  const thread = await f.mau.partners.open(alice, agentId, "排查订单", "orders");
  await page.goto(f.base + "?agent=" + agentId);
  await see(partner).toHaveAttribute("aria-current", "true");
  const nav = page.locator('.app-switch-item[data-id="schedules"]'), detail = page.locator(".mau-task-detail");
  const editor = page.locator(".mau-schedule-editor");
  const button = (box: Locator, name: string) => box.getByRole("button", { name, exact: true });
  const composer = page.getByPlaceholder("发送消息…");
  await composer.fill("尚未发送");
  await nav.click();
  await see(page.locator(".mau-task-empty")).toContainText("暂无定时任务");
  await button(page.locator(".mau-task-empty"), "新建").click();
  await see(editor.locator(".mau-schedule-advanced .og-disclosure-toggle")).toHaveAttribute("aria-expanded", "false");
  await editor.locator('input[maxlength="100"]').fill("晨报");
  await editor.locator("textarea").fill("汇总今日异常");
  await button(editor, "创建并启用").click();
  await see(detail.locator("h2")).toHaveText("晨报");
  const target = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  expect(f.mau.proactive.list(alice)).toMatchObject([{ agentId, targetSessionId: target, status: "active", mode: "conversational" }]);
  await button(detail, "暂停").click();
  await see(button(detail, "恢复")).toBeEnabled();
  await detail.locator(".mau-task-target").click();
  await see(partner.locator(".mau-alarm")).toHaveAttribute("data-state", "paused");
  await see(composer).toHaveValue("尚未发送");
  await page.locator("button.mau-chat-title").click();
  await page.locator(".mau-profile-tasks").getByText("晨报", { exact: true }).click();
  await editor.locator('input[maxlength="100"]').fill("每日简报");
  await button(editor, "保存").click();
  await see(page.locator(".mau-profile-tasks")).toContainText("每日简报");
  await page.locator(".mau-roster-back").click();
  await page.locator(".mau-schedule-card button").first().click();
  await button(editor, "恢复").click();
  await see(partner.locator(".mau-alarm")).toHaveAttribute("data-state", "active");
  await nav.click();
  await button(detail, "立即运行").click();
  // The fixture exposes the scheduler without starting its background timer.
  await see(detail.locator(".mau-task-result")).toContainText("排队中");
  await f.until(async () => {
    await f.mau.proactive.tick();
    return !f.mau.proactive.list(alice)[0]?.activeRun;
  }, "schedule finished");
  await see(detail.locator(".mau-task-result")).toContainText("已完成", { timeout: 12000 });
  await button(detail, "删除").click();
  await page.locator(".confirm-dialog .danger-button").click();
  await see(page.locator(".mau-task-empty")).toContainText("暂无定时任务");
  await button(page.locator(".mau-task-empty"), "新建").click();
  await editor.locator('input[maxlength="100"]').fill("每周检查");
  await editor.locator("textarea").fill("检查订单");
  await button(editor, "每周").click();
  await editor.locator(".mau-schedule-advanced .og-disclosure-toggle").click();
  await editor.getByRole("combobox", { name: "归属对话" }).click();
  await page.getByRole("option", { name: "排查订单" }).click();
  await button(editor, "创建并启用").click();
  await see(detail.locator(".mau-task-target")).toContainText("排查订单");
  await page.setViewportSize({ width: 390, height: 844 });
  await button(detail, "返回").click();
  await see(nav).toBeVisible();
  await page.locator(".mau-task-rows button").first().click();
  await see(nav).toBeHidden();
  expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await detail.locator(".mau-task-target").click();
  await see(page.locator("[data-thread-page]")).toHaveAttribute("data-thread-page", thread.id);
  await page.setViewportSize({ width: 1280, height: 860 });
  await see(partner.locator(".mau-alarm")).toHaveCount(0);
  await see(page.locator('[data-thread-row="' + thread.id + '"] .mau-alarm')).toBeVisible();
  expect(errors).toEqual([]);
}, 90000);

it.skipIf(!built)("aligns roster alarms, dots, running marks and hover controls on one axis", async () => {
  const { f, agentId, page, errors, partner } = await setup();
  const schedules = [{ ruleId: "daily", status: "active", schedule: { type: "daily", at: "09:00" } }];
  const threads = [0,1,2].map(i => {
    const id = "ps-" + String(i).padStart(32, "0"), at = new Date().toISOString();
    return { id, chatId: "obs:" + agentId + ":" + id, title: "订单 " + i, startedBy: { id: "", name: "" },
      createdAt: at, lastAt: at, hot: true, turns: 1, schedules, working: i === 1, pendingApproval: i === 2 };
  });
  await page.route("**/agents/" + agentId + "/sessions", route => route.fulfill({ json: { data: threads, active: threads, earlier: null, mainSchedules: schedules } }));
  await page.goto(f.base);
  const row = (i: number) => page.locator('[data-thread-row="' + threads[i]!.id + '"]');
  const offset = async (row: Locator, mark: Locator) => {
    const b = (await row.boundingBox())!, m = (await mark.boundingBox())!;
    return b.x + b.width - m.x - m.width / 2;
  };
  await see(partner.locator(".mau-alarm")).toBeVisible();
  for (const r of [partner, row(0)]) {
    await page.mouse.move(800, 400);
    await see(r.locator(".mau-alarm")).toBeVisible();
    expect(await offset(r, r.locator(".mau-alarm"))).toBe(18);
    await r.hover();
    expect(await offset(r, r.locator("..").locator(".mau-roster-info"))).toBe(18);
    await see(r.locator(".mau-roster-meta")).toHaveCSS("visibility", "hidden");
  }
  for (const i of [1,2]) {
    const r = row(i);
    expect(await offset(r, r.locator(".mau-alarm"))).toBe(38);
    expect(await offset(r, r.locator(".mau-thread-mark,.mau-thread-dot"))).toBe(18);
  }
  expect(errors).toEqual([]);
}, 35000);
