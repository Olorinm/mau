import { afterEach, expect, it } from "vitest";
import { chromium, webkit, expect as see, type Locator } from "@playwright/test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alice } from "./fixtures/mau.js";
import { partnersFixture } from "./fixtures/partners.js";

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function setup(engine = chromium, timezoneId?: string) {
  const f = await partnersFixture(cleanup, { webRoot });
  const browser = await engine.launch({ headless: true });
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", ...(timezoneId && { timezoneId }), reducedMotion: "reduce", viewport: { width: 1280, height: 860 }, extraHTTPHeaders: f.edgeHeaders() });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const agentId = f.agent.id;
  return { f, agentId, page, errors, partner: page.locator('.mau-roster-row[data-chat-key="agent:' + agentId + '"]') };
}

for (const engine of [chromium, webkit]) {
  it.skipIf(!built || (engine === webkit && !process.env.CI && !existsSync(webkit.executablePath())))(
    `keeps the schedule draft and editor in place when opening menus in ${engine.name()}`, async () => {
      const { f, agentId, page, errors } = await setup(engine);
      const targetSessionId = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
      expect((await f.api("/proactive", { agentId, targetSessionId, name: "月报", goal: "汇总本月进展",
        timeZone: "Asia/Shanghai", schedule: { type: "monthly", day: 1, at: "09:00" } })).status).toBe(201);
      await page.goto(f.base);
      await page.locator('.app-switch-item[data-id="schedules"]').click();
      const editor = page.locator(".mau-schedule-editor");
      const name = editor.getByLabel("名称");
      const day = editor.getByRole("combobox", { name: "重复" });
      const layout = () => editor.evaluate(el => ({
        box: el.getBoundingClientRect().toJSON(), actions: el.querySelector(".agent-modal-actions")!.getBoundingClientRect().toJSON(),
        scrollHeight: el.scrollHeight, scrollTop: el.scrollTop,
      }));
      const checkMenu = async (trigger: Locator, role: "menu" | "listbox", align?: "start" | "end") => {
        await trigger.scrollIntoViewIfNeeded();
        const before = await layout();
        await trigger.click();
        const popup = editor.getByRole(role);
        await see(popup).toBeVisible();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect(await layout()).toEqual(before);
        if (align) {
          const anchor = (await trigger.boundingBox())!, menu = (await popup.boundingBox())!;
          expect(menu.x).toBeGreaterThanOrEqual(before.box.left);
          expect(menu.x + menu.width).toBeLessThanOrEqual(before.box.right);
          // Floating UI rounds placement to a device pixel, including in odd-width windows.
          const edge = (box: typeof menu) => align === "start" ? box.x : box.x + box.width;
          expect(Math.abs(edge(menu) - edge(anchor))).toBeLessThanOrEqual(0.5);
        }
        await page.keyboard.press("Escape");
        await see(popup).toBeHidden();
        await see(trigger).toBeFocused();
        await see(name).toHaveValue("未保存的月报");
        expect(await layout()).toEqual(before);
      };
      for (const viewport of [{ width: 1280, height: 860 }, { width: 693, height: 733 }, { width: 390, height: 844 }, { width: 375, height: 510 }]) {
        await page.setViewportSize(viewport);
        await page.locator(".mau-task-card-trigger").click();
        await see(editor).toContainText("尚未运行");
        await name.fill("未保存的月报");
        await checkMenu(editor.getByRole("button", { name: "更多", exact: true }), "menu");
        await editor.getByRole("button", { name: "每周", exact: true }).click();
        await see(day).toHaveText("周一");
        await checkMenu(day, "listbox", "start");
        await editor.getByRole("button", { name: "每月", exact: true }).click();
        await see(day).toHaveText("1 日");
        await checkMenu(day, "listbox", "start");
        await day.click();
        await editor.getByRole("option", { name: "31 日", exact: true }).click();
        await see(day).toHaveText("31 日");
        // Focusing the last option should scroll the list alone.
        await checkMenu(day, "listbox", "start");
        await editor.locator(".mau-schedule-advanced .og-disclosure-toggle").click();
        const notify = editor.getByRole("combobox", { name: "通知" });
        await see(notify).toBeVisible();
        await editor.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await checkMenu(notify, "listbox", "end");
        await page.keyboard.press("Escape");
        await see(editor).toBeHidden();
      }
      expect(errors).toEqual([]);
    }, 45_000,
  );
}

it.skipIf(!built)("manages schedules across the task page, partner profile, conversation and thread", async () => {
  const { f, agentId, page, errors, partner } = await setup();
  f.respond(async () => "今天没有异常。");
  const other = await f.api("/proactive", { agentId, name: "Wrong target", goal: "Report",
    targetSessionId: "not-an-owner-session", timeZone: "Asia/Shanghai", schedule: { type: "daily", at: "09:00" } });
  expect(other).toMatchObject({ status: 403, data: { error: "invalid_schedule_target" } });
  expect(f.mau.proactive.list(alice)).toEqual([]);
  const thread = await f.mau.partners.open(alice, agentId, "排查订单", "orders");
  await page.goto(f.base + "?agent=" + agentId);
  await see(partner).toHaveAttribute("aria-current", "true");
  const nav = page.locator('.app-switch-item[data-id="schedules"]');
  const tasks = page.locator(".mau-tasks-surface"), card = tasks.locator(".mau-task-card-trigger");
  const more = tasks.getByRole("button", { name: "更多操作" });
  const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });
  const editor = page.locator(".mau-schedule-editor");
  const button = (box: Locator, name: string) => box.getByRole("button", { name, exact: true });
  const composer = page.getByPlaceholder("发送消息…");
  await composer.fill("尚未发送");
  await nav.click();
  await see(tasks).toContainText("暂无定时任务");
  await see(tasks.getByRole("searchbox")).toHaveCount(0);
  await see(tasks.getByRole("navigation")).toHaveCount(0);
  await button(tasks, "新建").click();
  await see(editor.locator(".mau-schedule-advanced .og-disclosure-toggle")).toHaveAttribute("aria-expanded", "false");
  await editor.locator('input[maxlength="100"]').fill("晨报");
  await editor.locator("textarea").fill("汇总今日异常");
  await button(editor, "创建并启用").click();
  await see(card).toContainText("晨报");
  await card.click();
  await see(editor.getByLabel("名称")).toHaveValue("晨报");
  await see(editor.getByLabel("要做什么")).toHaveValue("汇总今日异常");
  await see(editor).toContainText("尚未运行");
  await editor.getByLabel("名称").fill("今日晨报");
  await button(editor, "保存").click();
  await see(card).toContainText("今日晨报");
  const target = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  expect(f.mau.proactive.list(alice)).toMatchObject([{ agentId, targetSessionId: target, status: "active" }]);
  await more.click();
  await see(page.getByRole("menuitem")).toHaveText(["暂停", "立即运行", "删除"]);
  await menuItem("暂停").click();
  await see(tasks).toContainText("暂无已开启的任务");
  await see(card).toContainText("已暂停");
  await more.click();
  await see(menuItem("立即运行")).toHaveAttribute("aria-disabled", "true");
  await menuItem("恢复").click();
  await see(card).toContainText("已开启");
  await more.click();
  await menuItem("暂停").click();
  await see(card).toContainText("已暂停");
  await card.click();
  await see(button(editor, "恢复")).toBeEnabled();
  await see(editor.locator(".mau-task-target")).toContainText("主对话");
  await editor.locator(".mau-task-target").click();
  await see(partner.locator(".mau-alarm")).toHaveAttribute("data-state", "paused");
  await see(composer).toHaveValue("尚未发送");
  await page.locator("button.mau-chat-title").click();
  await page.locator(".mau-profile-tasks").getByText("今日晨报", { exact: true }).click();
  await editor.locator('input[maxlength="100"]').fill("每日简报");
  await button(editor, "保存").click();
  await see(page.locator(".mau-profile-tasks")).toContainText("每日简报");
  await page.locator(".mau-roster-back").click();
  await page.locator(".mau-schedule-card button").first().click();
  await button(editor, "恢复").click();
  await see(partner.locator(".mau-alarm")).toHaveAttribute("data-state", "active");
  await nav.click();
  await more.click();
  await menuItem("立即运行").click();
  await see(card).toContainText("运行中");
  await card.click();
  await see(button(editor, "保存")).toBeDisabled();
  // The fixture exposes the scheduler without starting its background timer.
  await see(editor.locator(".mau-editor-runs")).toContainText("排队中");
  await f.until(async () => {
    await f.mau.proactive.tick();
    return !f.mau.proactive.list(alice)[0]?.activeRun;
  }, "schedule finished");
  await see(editor.locator(".mau-editor-runs")).toContainText("已完成", { timeout: 12000 });
  await see(editor.locator(".mau-editor-run-summary")).toContainText("今天没有异常");
  await button(editor, "关闭").click();
  await more.click();
  await menuItem("删除").click();
  await page.locator(".confirm-dialog .danger-button").click();
  await see(tasks).toContainText("暂无定时任务");
  await button(tasks, "新建").click();
  await editor.locator('input[maxlength="100"]').fill("每周检查");
  await editor.locator("textarea").fill("检查订单");
  await button(editor, "每周").click();
  await editor.locator(".mau-schedule-advanced .og-disclosure-toggle").click();
  await editor.getByRole("combobox", { name: "归属对话" }).click();
  await page.getByRole("option", { name: "排查订单" }).click();
  await button(editor, "创建并启用").click();
  await see(card).toContainText("每周检查");
  await page.setViewportSize({ width: 390, height: 844 });
  await see(nav).toBeVisible();
  await card.click();
  await see(editor.locator(".mau-task-target")).toContainText("排查订单");
  await editor.locator(".mau-schedule-advanced .og-disclosure-toggle").click();
  await see(editor.getByRole("combobox", { name: "通知" })).toBeVisible();
  expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await editor.locator(".mau-task-target").click();
  await see(page.locator("[data-thread-page]")).toHaveAttribute("data-thread-page", thread.id);
  await page.setViewportSize({ width: 1280, height: 860 });
  await see(partner.locator(".mau-alarm")).toHaveCount(0);
  await see(page.locator('[data-thread-row="' + thread.id + '"] .mau-alarm')).toBeVisible();
  expect(errors).toEqual([]);
}, 90000);

it.skipIf(!built)("filters and searches task groups across themes and screen sizes", async () => {
  const { f, page, agentId, errors } = await setup();
  const targetSessionId = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  for (const input of [
    { name: "早间简报", goal: "整理项目动态", status: "active" },
    { name: "检查订单", execution: { type: "direct", message: "核对未发货清单" }, status: "active" },
    { name: "每周总结", goal: "总结本周工作", status: "paused", schedule: { type: "weekly", weekday: 5, at: "17:00" } },
  ]) {
    expect((await f.api("/proactive", { agentId, targetSessionId, timeZone: "Asia/Shanghai",
      schedule: { type: "daily", at: "09:00" }, ...input })).status).toBe(201);
  }
  await page.goto(f.base);
  await page.locator('.app-switch-item[data-id="schedules"]').click();
  const tasks = page.locator(".mau-tasks-surface"), tabs = tasks.getByRole("navigation");
  const search = tasks.getByRole("searchbox"), cards = tasks.locator(".mau-task-card-trigger");
  await see(cards).toHaveCount(3);
  await see(tabs.getByRole("button")).toHaveText(["全部", "已开启", "已暂停", "已完成"]);
  await see(tasks.locator(".mau-task-dot")).toHaveCount(2);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const width of [1280, 741, 740, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const boxes = await cards.evaluateAll(els => els.map(el => el.getBoundingClientRect()));
      expect(boxes[0]!.top === boxes[1]!.top).toBe(width > 740);
      expect(await tasks.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  }
  await tasks.getByRole("heading", { name: "已暂停" }).getByRole("button").click();
  await see(tabs.getByRole("button", { name: "已暂停" })).toHaveAttribute("aria-pressed", "true");
  await see(cards).toHaveCount(1);
  await see(cards).toContainText("每周总结");
  await search.fill("订单");
  await see(cards).toHaveCount(0);
  await tabs.getByRole("button", { name: "全部" }).click();
  await see(cards).toContainText("检查订单");
  for (const [term, count] of [["项目动态", 1], ["未发货", 1], ["每周五", 1], ["已暂停", 1], ["每天", 2], [" HELPER ", 3], ["无结果", 0]] as const) {
    await search.fill(term);
    await see(cards).toHaveCount(count);
  }
  await see(tasks).toContainText("没有找到");
  await tasks.getByRole("button", { name: "清空搜索" }).click();
  await see(cards).toHaveCount(3);
  expect(errors).toEqual([]);
}, 35000);

it.skipIf(!built)("keeps execution in Advanced and preserves direct reminders when reopening and editing", async () => {
  const { f, page, errors } = await setup();
  await page.goto(f.base);
  await page.locator('.app-switch-item[data-id="schedules"]').click();
  const tasks = page.locator(".mau-tasks-surface"), editor = page.locator(".mau-schedule-editor");
  const advanced = editor.locator(".mau-schedule-advanced");
  const toggle = advanced.locator(".og-disclosure-toggle");
  const execution = editor.getByRole("group", { name: "执行方式" });
  const direct = advanced.getByRole("button", { name: "直接提醒" });
  await tasks.getByRole("button", { name: "新建" }).click();
  await see(execution).toBeHidden();
  await editor.getByLabel("名称").fill("午休");
  await editor.getByLabel("要做什么").fill("站起来走一走");
  await toggle.click();
  await see(execution).toBeVisible();
  await direct.click();
  await toggle.click();
  await see(execution).toBeHidden();
  await see(editor.getByLabel("提醒内容")).toHaveValue("站起来走一走");
  await editor.getByRole("button", { name: "创建并启用" }).click();
  const card = tasks.locator(".mau-task-card-trigger");
  await card.click();
  await see(execution).toBeHidden();
  await editor.getByLabel("提醒内容").fill("休息五分钟");
  await toggle.click();
  await see(direct).toHaveAttribute("aria-pressed", "true");
  await editor.getByRole("button", { name: "保存" }).click();
  await see(editor).toBeHidden();
  expect(f.mau.proactive.list(alice)).toMatchObject([{ execution: { type: "direct", message: "休息五分钟" } }]);
  expect(errors).toEqual([]);
}, 35000);

it.skipIf(!built)("separates completed reminders and shows both date and time in the one-time editor", async () => {
  const { f, page, agentId, errors } = await setup();
  const targetSessionId = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  const saved = await f.api("/proactive", { agentId, targetSessionId, name:"会前提醒", status:"active",
    timeZone:"Asia/Shanghai", schedule:{type:"once", at:"2030-07-15T09:15:00+08:00"}, execution:{type:"direct", message:"开会"} });
  expect(saved.status).toBe(201);
  await page.route("**/_mau/v1/proactive", async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.data[0].status = "completed";
    await route.fulfill({ response, json:body });
  });
  await page.goto(f.base);
  await page.locator('.app-switch-item[data-id="schedules"]').click();
  const tasks = page.locator(".mau-tasks-surface");
  await see(tasks.locator('[aria-label="已完成"] .mau-task-card-trigger')).toContainText("会前提醒");
  await see(tasks.locator('[aria-label="已开启"] .mau-task-card-trigger')).toHaveCount(0);
  await see(tasks.locator(".mau-task-card-trigger")).not.toContainText(/\d+:\d+:\d+/);
  await tasks.getByRole("button",{name:"新建",exact:true}).click();
  await page.getByRole("button",{name:"一次",exact:true}).click();
  const picker = page.locator('input[type="datetime-local"]');
  for (const width of [1280,390]) {
    await page.setViewportSize({ width,height:844 });
    await see(picker).toBeVisible();
    expect(await picker.evaluate(el => el.clientWidth >= 230 && el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
}, 35000);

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

it.skipIf(!built)("displays and saves a one-time task in its own zone when the browser uses another", async () => {
  const { f, agentId, page, errors } = await setup(chromium, "America/Los_Angeles");
  const targetSessionId = (await f.service.runtime(agentId)).extension!.sessions!.openOwnerConversation().sessionId;
  const saved = await f.api("/proactive", { agentId, targetSessionId, name: "早会", timeZone: "Asia/Shanghai",
    schedule: { type: "once", at: "2030-07-15T01:15:00Z" }, execution: { type: "direct", message: "开会" } });
  expect(saved.status).toBe(201);
  await page.goto(f.base);
  await page.locator('.app-switch-item[data-id="schedules"]').click();
  const card = page.locator(".mau-task-card-trigger").filter({ hasText: "早会" });
  await see(card).toContainText("09:15");
  await card.click();
  const editor = page.locator(".mau-schedule-editor");
  await see(editor.getByText("Asia/Shanghai", { exact: true })).toBeVisible();
  const field = editor.locator('input[type="datetime-local"]');
  await see(field).toHaveValue("2030-07-15T09:15");
  await field.fill("2030-07-15T10:20");
  const update = page.waitForRequest(request => request.method() === "PUT" && request.url().includes("/proactive/"));
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  expect((await update).postDataJSON().rule.schedule.at).toBe("2030-07-15T02:20:00.000Z");
  await see(card).toContainText("10:20");
  expect(errors).toEqual([]);
}, 35000);

it("rejects missing wall times, chooses the earlier overlap and preserves fractional offsets", async () => {
  const { scheduledInstant, localMinute } = await import("../web/src/screens/schedule-time.js");
  expect(scheduledInstant("2030-03-10T02:30", "America/New_York")).toBe("");
  expect(scheduledInstant("2030-11-03T01:30", "America/New_York")).toBe("2030-11-03T05:30:00.000Z");
  expect(scheduledInstant("2030-07-15T09:15", "Asia/Kathmandu")).toBe("2030-07-15T03:30:00.000Z");
  expect(localMinute(Date.parse("2030-07-15T03:30:00Z"), "Asia/Kathmandu")).toBe("2030-07-15T09:15");
});
