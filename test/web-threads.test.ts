import { afterEach, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, webkit, expect as see, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { SPENT_IDLE_MS, SPENT_TOKENS, type SessionUse } from "../src/partner-sessions.js";
import { continuedText } from "../src/partner-text.js";
import { partnersFixture, type PartnersFixture, type Turn } from "./fixtures/partners.js";
import { partnerConversations, tripAnswer, tripMessage } from "./fixtures/partner-console.js";

// Browser acceptance of a partner's sessions as threads of its page, in the built console: where a piece of work
// stands, what opens beside the conversation, and writing in it.
const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function browser(f: PartnersFixture, engine = chromium) {
  const instance = await engine.launch({ headless: true });
  cleanup.push(() => instance.close());
  const context = await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1280, height: 900 }, extraHTTPHeaders: f.edgeHeaders() });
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

for (const engine of [chromium, webkit]) {
  it.skipIf(!built)("keeps editing focus inside the control on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot });
    const { page, errors } = await browser(f, engine);
    await openChat(page, f, f.agent.id);
    const flat = async (element: Locator, inset = false) => {
      await see(element).toHaveCSS("outline-style", "none");
      await see(element).toHaveCSS("box-shadow", inset ? /inset/ : "none");
    };
    const search = page.locator(".mau-roster-top .rooms-search");
    const input = search.locator("input");
    await input.click();
    await input.fill("订单");
    await flat(input);
    await flat(search, true);
    await input.press("Escape");
    const composer = page.locator(".room-composer .opengrove-composer");
    const editor = composer.locator(".opengrove-question");
    await editor.click();
    await flat(editor);
    await flat(composer);
    await page.keyboard.press("Tab");
    const plus = composer.locator(".opengrove-composer-plus");
    await plus.focus();
    await see(plus).toHaveCSS("outline-style", "none");
    await see(plus).not.toHaveCSS("box-shadow", "none");
    await page.locator("[data-roster-add]").press("Enter");
    const menu = page.getByRole("menu");
    await page.keyboard.press("ArrowDown");
    const item = menu.locator("[data-highlighted]").first();
    await see(item).toBeVisible();
    await see(item).toHaveCSS("outline-style", "none");
    await see(menu).toHaveCSS("outline-style", "none");
    await page.getByRole("menuitem", { name: "新建伙伴" }).click();
    const dialog = page.getByRole("dialog", { name: "新建伙伴" });
    await see(dialog).toHaveCSS("outline-style", "none");
    const name = dialog.getByLabel("名称");
    await name.click();
    await flat(name, true);
    await name.press("Tab");
    const duty = dialog.getByLabel("职责");
    await see(duty).toBeFocused();
    await flat(duty, true);
    await page.keyboard.press("Escape");
    await see(dialog).toBeHidden();
    await page.locator('.room-header [aria-label="搜索聊天记录"]').click();
    const history = page.locator(".room-message-search-field");
    await history.locator("input").click();
    await flat(history.locator("input"));
    await flat(history, true);
    expect(errors).toEqual([]);
  }, 45_000);

  for (const text of ["开始核对。", "多行正文，核对字幕和画面中的品名与价格。".repeat(10)]) {
    it.skipIf(!built)("keeps streamed text visible through a tool step (" + text.length + ") on " + engine.name(), async () => {
      const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
      await f.say(id, "核对字幕和画面。\n".repeat(40));
      const turn = await f.turnOf(id), runId = turn.runId, { events } = f.runs.get(runId)!;
      const tool = (callId: string) => ({ runId, type: "tool.started", callId, tool: "search", input: {} });
      events.push(tool("first"), { runId, type: "assistant.delta", itemId: "report", text });
      const { page, errors } = await browser(f, engine);
      await openChat(page, f, id);
      const stream = page.locator(".room-message-stream");
      const reply = stream.locator(".from-agent .room-chat-bubble");
      const toggle = stream.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
      await see(reply).toHaveText(text);
      const previous = stream.locator(".from-user .room-chat-bubble");
      const top = () => previous.evaluate(el => el.getBoundingClientRect().top);
      await expect.poll(() => stream.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
      await stream.evaluate(() => document.fonts.ready.then(() => undefined));
      await expect.poll(() => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBe(0);
      const before = await top();
      events.push(tool("second"));
      await see(toggle).toContainText("+1");
      await see(reply).toHaveText(text);
      expect(await top()).toBeCloseTo(before, 0);
      await toggle.evaluate(el => (el as HTMLElement).click());
      await see(stream.getByText(text, { exact: true })).toHaveCount(1);
      await toggle.evaluate(el => (el as HTMLElement).click());
      const next = text.replace("核对", "确认");
      events.push({ runId, type: "assistant.delta", itemId: "progress", text: next });
      await see(reply).toHaveText([text, next]);
      await see(toggle).toHaveCount(1);
      await expect.poll(() => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBe(0);
      expect(await reply.evaluateAll(nodes => nodes[1]!.getBoundingClientRect().top - nodes[0]!.getBoundingClientRect().bottom)).toBe(8);
      await toggle.evaluate(el => (el as HTMLElement).click());
      await see(stream.getByText(text, { exact: true })).toHaveCount(1);
      await see(stream.getByText(next, { exact: true })).toHaveCount(1);
      end(turn, [text, next].join("\n\n"));
      expect(errors).toEqual([]);
    }, 30_000);
  }

  it.skipIf(!built)("respects small scrolls and follows composer and dock resizes at the end on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
    await f.say(id, "核对字幕和画面。\n".repeat(40));
    const turn = await f.turnOf(id);
    f.runs.get(turn.runId)!.events.push({ runId: turn.runId, type: "assistant.delta", text: "开始核对。" });
    const { page, errors } = await browser(f, engine);
    await openChat(page, f, id);
    const stream = page.locator(".room-message-stream");
    await see(stream.locator(".from-agent .room-chat-bubble")).toHaveText("开始核对。");
    await stream.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const gap = () => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const top = () => stream.evaluate(el => el.scrollTop);
    const dock = page.locator(".mau-question-dock");
    const grow = (size: number) => dock.evaluate((el, n) => {
      el.style.cssText = n ? "display: block; height: " + n + "px; margin-block: 0" : "";
    }, size);
    await expect.poll(top).toBeGreaterThan(100);
    await stream.hover();
    await page.mouse.wheel(0, -30);
    await expect.poll(gap).toBe(30);
    await page.mouse.wheel(0, 1);
    await expect.poll(gap).toBe(29);
    const reading = await top();
    await grow(60);
    await expect.poll(gap).toBe(89);
    expect(await top()).toBe(reading);
    await grow(0);
    await stream.evaluate(el => new Promise<void>(resolve => {
      el.addEventListener("scroll", () => resolve(), { once: true });
      el.scrollTop = el.scrollHeight;
    }));
    await expect.poll(gap).toBe(0);
    await grow(60);
    await expect.poll(top).toBe(reading + 89);
    await grow(0);
    const editor = page.locator(".opengrove-question");
    await editor.fill("一\n二\n三\n四");
    await expect.poll(gap).toBe(0);
    const bottom = await top();
    await editor.press("End");
    await editor.press("a");
    await editor.press("b");
    expect(await top()).toBe(bottom);
    expect(await gap()).toBe(0);
    end(turn, "已完成。");
    expect(errors).toEqual([]);
  }, 30_000);

  it.skipIf(!built)("leaves rubber banding alone and resumes following after growth on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
    await f.say(id, "查看画面。\n".repeat(40));
    const turn = await f.turnOf(id);
    f.runs.get(turn.runId)!.events.push({ runId: turn.runId, type: "assistant.delta", text: "开始核对。" });
    const { page, errors } = await browser(f, engine);
    await openChat(page, f, id);
    const stream = page.locator(".room-message-stream");
    await see(stream.locator(".from-agent .room-chat-bubble")).toHaveText("开始核对。");
    await stream.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect.poll(() => stream.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
    const result = await stream.evaluate(async el => {
      const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const start = el.scrollHeight - el.clientHeight, writes: number[] = [];
      let top = start;
      const scroll = (value: number) => { top = value; el.dispatchEvent(new Event("scroll")); };
      Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set(v: number) { writes.push(v); top = v; } });
      try {
        const child = el.querySelector<HTMLElement>(".from-user")!;
        for (const offset of [2, 5, 12]) scroll(start + offset);
        child.style.paddingBottom = "80px";
        await settle();
        const end = el.scrollHeight - el.clientHeight;
        // A stalled gesture can outlast the timer used on engines without scrollend.
        await new Promise(resolve => setTimeout(resolve, 200));
        scroll(start);
        const during = writes.slice();
        el.dispatchEvent(new Event("scrollend"));
        await settle();
        const after = top;
        scroll(-6);
        child.style.paddingBottom = "100px";
        await settle();
        return { start, end, during, after, writes };
      } finally { Reflect.deleteProperty(el, "scrollTop"); }
    });
    expect(result.end).toBeGreaterThan(result.start);
    expect(result.during).toEqual([]);
    expect(result.after).toBe(result.end);
    expect(result.writes).toEqual([result.end]);
    end(turn, "已完成。");
    expect(errors).toEqual([]);
  }, 30_000);

  it.skipIf(!built)("keeps message actions anchored while visible on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    for (const reply of ["已核对。", "请核对清单中的字幕、封面和画幅。".repeat(8)]) {
      f.respond(() => reply);
      await f.say(id, "确认结果");
      await f.until(async () => (await f.answers(id)).includes(reply), "completed reply");
    }
    const { page, errors } = await browser(f, engine);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openChat(page, f, id);
    const replies = page.locator(".room-message-stream article.from-agent");
    for (const [index, placement] of ["right", "top"].entries()) {
      const row = replies.nth(index), bubble = row.locator(".room-chat-bubble"), toolbar = row.locator(".room-message-toolbar");
      await bubble.hover();
      await see(toolbar).toHaveAttribute("data-placement", placement);
      await see(toolbar).toHaveCSS("opacity", "1");
      const box = await bubble.boundingBox();
      // The placement can reset one frame after pointerleave, before the fade has finished.
      const leave = await toolbar.evaluateHandle(bar => {
        const start = bar.getBoundingClientRect();
        const drift = new Promise<number>(resolve => {
          let max = 0;
          const sample = () => {
            if (getComputedStyle(bar).visibility === "hidden") return resolve(max);
            const rect = bar.getBoundingClientRect();
            max = Math.max(max, Math.hypot(rect.x - start.x, rect.y - start.y));
            requestAnimationFrame(sample);
          };
          sample();
        });
        return { drift };
      });
      await page.mouse.move(0, 0);
      await see(toolbar).toBeHidden();
      expect(await leave.evaluate(result => result.drift)).toBeLessThan(1);
      expect(await bubble.boundingBox()).toEqual(box);
    }
    expect(errors).toEqual([]);
  }, 30_000);

  it.skipIf(!built)("searches and previews archived threads without reopening on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(() => "已登记到档案");
    const { data } = await f.api(`/agents/${id}/sessions`, { text: "飞书多维表共享能力方案", key: "archived-search" });
    await f.until(async () => (await f.thread(id, data.id)).some(e => e.kind === "message" && e.text === "已登记到档案"), "archived answer");
    await f.mau.partners.archiveThread("@alice:example.test", id, data.id, true);
    f.respond(() => `查看 [@飞书多维表共享能力方案](mau://thread/${data.id}.w2)`);
    await f.say(id, "链接");
    await f.until(async () => (await f.answers(id)).length > 0, "link");
    const { page, errors } = await browser(f, engine);
    await openChat(page, f, id);
    const row = page.locator(`[data-thread-row="${data.id}"]`);
    const foot = page.locator(".mau-replacement[data-archived]");
    const link = page.locator(".mau-topic-link").first();
    await see(link).toHaveText("飞书多维表共享能力方案");
    await see(link.locator("svg path")).toHaveCount(1);
    await see(link).toHaveCSS("border-radius", "999px");
    const linkColor = () => link.evaluate(el => {
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.fillStyle = getComputedStyle(el).backgroundColor;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    });
    const expectPurple = async (opacity: number) => {
      const [r, g, b, a] = await linkColor();
      for (const [actual, expected] of [[r, 120], [g, 120], [b, 240], [a, 255 * opacity]])
        expect(Math.abs(actual! - expected!)).toBeLessThan(5);
    };
    await expectPurple(0.14);
    await link.hover();
    await expect.poll(async () => (await linkColor())[3]).toBeGreaterThan(56);
    await expectPurple(0.23);
    await link.click();
    await see(foot).toContainText("此话题已归档。要继续，请先取消归档。");
    await see(page.locator(".room-composer")).toHaveCount(0);
    await see(row).toHaveCount(0);
    const seam = page.getByRole("separator", { name: "调整会话列表宽度" });
    for (let i = 0; i < 6; i++) await seam.press("ArrowLeft");
    await see(page.locator('.mau-roster[data-mode="strip"]')).toBeVisible();
    await page.keyboard.press("Meta+k");
    await see(page.locator(".mau-roster[data-search-overlay]")).toBeVisible();
    const input = page.locator(".mau-roster-top input");
    await see(input).toBeFocused();
    await input.fill("飞");
    await see(page.locator(".mau-topic-hit")).toContainText("已归档");
    await input.press("Enter");
    await see(foot).toBeVisible();
    await see(row).toHaveCount(0);
    await page.getByRole("separator", {name:"调整会话列表宽度"}).press("ArrowRight");
    await foot.getByRole("button", {name:"取消归档"}).click();
    await see(page.locator(".room-composer textarea")).toBeFocused();
    await see(row).toBeVisible();
    await see(page.locator(".toast")).toHaveCount(0);
    expect(errors).toEqual([]);
  }, 45_000);
}

it.skipIf(!built)("keeps cancellation on the stopped turn while the next thread message starts, including after reload", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
  await f.say(id, "主对话");
  await f.turnOf(id);
  const end = f.hold();
  const thread = await f.mau.partners.open("@alice:example.test", id, "第一轮", "first");
  await f.turnOf(id, 1);
  const { page, errors } = await browser(f);
  const row = page.locator(`[data-thread-row="${thread.id}"]`), panel = page.locator(`[data-thread-page="${thread.id}"]`);
  await openChat(page, f, id);
  await row.click();
  await see(panel).toContainText("第一轮");
  await f.reply(id, thread.id, "排队的下一轮", "second");
  await see(panel).toContainText("排队的下一轮");
  const stop = await f.workApi(`${f.workChat(id, thread.id)}/turns/${thread.turnId}/cancel`, {});
  expect(stop.status).toBe(200);
  const next = await f.turnOf(id, 2);
  expect(next.text).toBe("排队的下一轮");
  const check = async () => {
    await see(panel.locator('.mau-run[aria-label="已由你停止"]')).toHaveCount(1);
    await see(panel.getByRole("button", { name: "停止运行", exact: true })).toBeVisible();
    await see(panel.getByText("正在停止当前任务。", { exact: true })).toHaveCount(0);
  };
  await check();
  await page.reload();
  await row.click();
  await check();
  end(next, "第二轮完成");
  await see(panel).toContainText("第二轮完成");
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("shows one centered native renewal before the triggering message, live and on reload", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), agent = f.agent.id;
  f.respond(() => "已记下预算");
  const { id } = (await f.api(`/agents/${agent}/sessions`, { text: "讨论旅行预算", key: "trip" })).data;
  const first = await f.turnOf(agent);
  await f.until(async () => {
    await f.mau.completedTurns.tick();
    return f.mau.partners.sessions.use(agent, id);
  }, "indexed first answer");
  const end = f.hold(), { page, errors } = await browser(f);
  await openChat(page, f, agent);
  const row = page.locator(`[data-thread-row="${id}"]`);
  await row.click();
  const panel = page.locator(`[data-thread-page="${id}"]`);
  const stream = panel.locator(".room-message-stream");
  await see(stream).toContainText("已记下预算");
  f.native.rejectSession = first.body.sessionId;
  await f.reply(agent, id, "沿用刚才的预算", "continue");
  const next = await f.turnOf(agent, 1);
  const check = async () => {
    const line = stream.locator('.room-chat-system > .mau-chat-divider[data-kind="window"]');
    await see(line).toHaveText("新对话");
    await see(line).toBeVisible();
    await see(line.locator("..")).toHaveCSS("text-align", "center");
    await see(stream).not.toContainText("已开启新的内核会话");
    await see(stream).toContainText(/已记下预算.*新对话.*沿用刚才的预算/s);
  };
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    await check();
    if (process.env.MAU_SHOTS) await page.screenshot({ path: process.env.MAU_SHOTS + "/renewal-" + theme + ".png", animations: "disabled" });
  }
  end(next, "预算已沿用");
  await see(stream).toContainText("预算已沿用");
  await page.reload();
  await row.click();
  await check();
  await see(stream).toContainText("预算已沿用");
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("docks an interrupted thread above its composer and releases the next message without replay", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), path = `/agents/${f.agent.id}/sessions`;
  f.respond(async () => { throw Object.assign(new Error("disconnected"), { outcomeUnknown: true }); });
  const { id } = (await f.api(path, { text: "只执行一次", key: "restart" })).data;
  await f.until(async () => (await f.thread(f.agent.id, id)).some(e => e.kind === "card"), "interrupted");
  f.respond(async () => "已继续处理");
  await f.reply(f.agent.id, id, "啥意思？", "next");
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const row = page.locator(`[data-thread-row="${id}"]`), panel = page.locator(`[data-thread-page="${id}"]`);
  await row.click();
  const dock = panel.locator(".mau-question-dock .thread-question-card");
  await see(dock).toBeVisible();
  await see(dock.getByRole("button", { name: /重新执行/ })).toBeVisible();
  await see(dock.getByRole("textbox")).toHaveCount(0);
  await see.poll(async () => {
    const card = await dock.boundingBox(), composer = await panel.locator(".opengrove-question").boundingBox();
    return !!card && !!composer && card.y + card.height <= composer.y;
  }).toBe(true);
  await see(panel.locator(".room-message-stream .thread-question-card")).toHaveCount(0);
  await see(panel.getByText("等待上一轮确认", { exact: true })).toBeVisible();
  await see(panel.locator('.mau-run[aria-label="执行中断，等待确认"]')).toBeVisible();
  await see(panel.getByText("执行中断，等待确认", { exact: true })).toHaveCount(1);
  await see(panel.getByText(/结束本轮后会继续/)).toHaveCount(0);
  await see(panel.locator('.mau-run[aria-label="正在执行"]')).toHaveCount(0);
  await dock.getByRole("button", { name: /不用了/ }).click();
  await see(dock).toHaveCount(0);
  await see(panel.locator('[data-card-source="router"][data-card-status="answered"]')).toBeVisible();
  await see(panel.getByText("已继续处理")).toBeVisible();
  expect(f.turns).toHaveLength(2);
  expect(f.turns[1]!.text).toBe("啥意思？");
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("opens a thread without a cached DM, reports failure, and ignores a superseded open", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f);
  const { page, errors } = await browser(f);
  let loads = 0;
  await page.route("**/web/chats?*", async route => {
    if (++loads === 1) return route.fulfill({ status: 503, json: { error: "request_failed" } });
    const response = await route.fetch();
    const json = await response.json();
    json.data = json.data.filter((chat: { chatId: string }) => chat.chatId !== f.chat(scene.trip.id));
    return route.fulfill({ response, json });
  });
  // Keep the booking unread. Opening the reporting hub would read it and hide its row.
  await openChat(page, f, scene.visa.id);
  const id = f.record(scene.messageIds[0]!).sessionId!;
  const row = page.locator(`[data-thread-row="${id}"]`), panel = page.locator(`[data-thread-page="${id}"]`);
  await see(row.locator(".mau-thread-dot")).toBeVisible();
  expect(loads).toBe(2);
  let opens = 0;
  const hold = Promise.withResolvers<void>();
  await page.route("**/web/chats/dm", async route => {
    if (++opens === 1) return route.fulfill({ status: 503, json: { error: "request_failed" } });
    if (opens === 2) {
      await hold.promise;
      // Isolate the late HTTP response from the independent chats.updated socket event.
      return route.fulfill({ json: { chatId: f.chat(scene.trip.id), kind: "dm", agentIds: [scene.trip.id], title: "korea-trip",
        generation: 1, lastSeq: 0, readSeq: 0, updatedAt: new Date().toISOString(), unread: 0, activeTurns: 0, pendingCards: 0, lastEvent: null, readOnly: false } });
    }
    await route.continue();
  });
  await row.click();
  await see(page.getByText("暂时无法打开对话，请重试。")).toBeVisible();
  await chip(page, scene.trip.id).click();
  await expect.poll(() => opens).toBe(2);
  await row.click();
  await chip(page, scene.visa.id).click();
  const late = page.waitForResponse("**/web/chats/dm");
  hold.resolve();
  await late;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await see(chip(page, scene.visa.id)).toHaveAttribute("aria-current", "true");
  await row.click();
  await see(panel).toBeVisible();
  // The transcript opens synchronously, before the parent DM request reaches Playwright.
  await expect.poll(() => opens).toBe(3);
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("opens the pressed thread once even when a new thread shifts the roster or conversation", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
  f.respond(async () => "已完成");
  const add = (key: string) => f.mau.partners.open("@alice:example.test", id, "导航话题 " + key, key);
  await f.say(id, "一条普通消息");
  await f.turnOf(id);
  // Fill the stream so that a new entry also scrolls the preceding ones up.
  for (let i = 0; i < 5; i++) await add("earlier" + i);
  const thread = await add("target");
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  const row = page.locator(`[data-thread-row="${thread.id}"]`);
  const link = page.locator(`.mau-thread-entry[data-thread="${thread.id}"]`);
  const panel = page.locator(`[data-thread-page="${thread.id}"]`);
  for (const [key, button] of [["roster", row], ["conversation", link]] as const) {
    await button.hover();
    const box = (await button.boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    const incoming = await add(key);
    await see(page.locator(`[data-thread-row="${incoming.id}"]`)).toBeVisible();
    if (key === "roster") {
      // New work should appear without pushing the pressed title away.
      expect((await button.boundingBox())!.y).toBeCloseTo(box.y);
    } else {
      await expect.poll(() => button.evaluate((node, point) => {
        const rect = node.getBoundingClientRect();
        return point < rect.top || point > rect.bottom;
      }, y)).toBe(true);
    }
    await see(page.locator("[data-thread-page]")).toHaveCount(0);
    await page.mouse.up();
    await see(panel).toBeVisible();
    await panel.getByRole("button", { name: "回到对话", exact: true }).click();
  }
  // A deliberate drag off the button must still cancel. Keyboard activation stays native.
  await row.hover();
  const box = (await row.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 20, { steps: 3 });
  await page.mouse.up();
  await see(page.locator("[data-thread-page]")).toHaveCount(0);
  await row.press("Enter");
  await see(panel).toBeVisible();
  expect(errors).toEqual([]);
}, 45_000);

for (const engine of [chromium, webkit]) {
  it.skipIf(!built || (engine === webkit && !process.env.CI && !existsSync(webkit.executablePath())))(
    `switches on the first click after sending while the receipt is pending (${engine.name()})`, async () => {
      const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
      f.respond(async () => "已完成");
      await f.say(id, "主对话");
      await f.turnOf(id);
      const thread = await f.mau.partners.open("@alice:example.test", id, "另一条话题", "target");
      await f.turnOf(id, 1);
      const { page, errors } = await browser(f, engine);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await openChat(page, f, id);
      const row = page.locator(`[data-thread-row="${thread.id}"]`);
      const panel = page.locator(`[data-thread-page="${thread.id}"]`);
      const editor = page.locator(".opengrove-question");
      await see(row).toBeVisible();
      await see(page.locator(".mau-run").first()).toHaveAttribute("aria-label", "已完成");
      for (const [fromMain, destination] of [[true, row], [false, chip(page, id)]] as const) {
        const hold = Promise.withResolvers<void>();
        const receipt = page.waitForResponse("**/messages");
        await page.route("**/messages", async route => {
          const response = await route.fetch();
          await hold.promise;
          await route.fulfill({ response });
        }, { times: 1 });
        await editor.fill(fromMain ? "从主对话发送" : "从话题发送");
        const box = (await destination.boundingBox())!;
        // The pointer starts at the editor. Use a single click without waiting for
        // the target to settle or retrying it if the send refreshes the sidebar.
        await editor.hover();
        await editor.press("Enter");
        try {
          await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
          await see(destination).toHaveAttribute("aria-current", "true");
          await see(panel).toHaveCount(fromMain ? 1 : 0);
        } finally { hold.resolve(); }
        expect((await receipt).ok()).toBe(true);
        await see(page.locator(".room-chat-stream")).toContainText(fromMain ? "另一条话题" : "从主对话发送");
        await see(destination).toHaveAttribute("aria-current", "true");
      }
      expect(errors).toEqual([]);
    }, 45_000);

  it.skipIf(!built || (engine === webkit && !process.env.CI && !existsSync(webkit.executablePath())))(
    `opens the original unread title when work reorders the list before the press (${engine.name()})`, async () => {
      const f = await partnersFixture(cleanup, { webRoot });
      const { hub, trip, end, messageIds } = await partnerConversations(f);
      const current = f.record(messageIds[0]!).sessionId!;
      const target = await f.mau.partners.open("@alice:example.test", trip.id, "整理费用明细", "expenses");
      end(await f.turnOf(trip.id, 1), "新的费用明细");
      // Releasing the fake Host does not publish the reply synchronously. Start with a completed, unread thread.
      await f.until(async () => (await f.thread(trip.id, target.id)).some(e => e.kind === "message" && e.text === "新的费用明细"), "expense reply");
      await f.say(hub, "再确认一次");
      const asking = await f.turnOf(hub, 2);
      const { page, errors } = await browser(f, engine);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await openChat(page, f, trip.id);
      const row = (id: string) => page.locator(`[data-thread-row="${id}"]`);
      const panel = page.locator("[data-thread-page]");
      await row(current).click();
      await see(panel).toHaveAttribute("data-thread-page", current);
      await see(row(target.id).locator(".mau-thread-dot")).toBeVisible();
      const label = row(target.id).locator(".mau-roster-thread-name");
      const first = (await row(target.id).boundingBox())!;
      const next = (await row(current).boundingBox())!;
      expect(first.y + first.height).toBeCloseTo(next.y);
      // No press yet. The older thread we are reading becomes active and would take
      // the hovered title's place. Do not use locator.click(), which follows a moving row.
      await label.hover();
      const box = (await label.boundingBox())!, y = box.y + box.height / 2;
      const refreshed = page.waitForResponse(async response => response.url().endsWith(`/agents/${trip.id}/sessions`)
        && response.ok() && (await response.json()).active?.[0]?.id === current);
      await asking.call("partners", { message: { to: "korea-trip", session: current, text: "再确认一次" } });
      await f.turnOf(trip.id, 2);
      await refreshed;
      await see(row(current).locator(".mau-thread-mark")).toBeVisible();
      expect((await label.boundingBox())!.y).toBeCloseTo(box.y);
      expect(await page.evaluate(() => document.hasFocus())).toBe(true);
      await page.mouse.down();
      // The shared button press animation must not shrink the hit area under a still finger.
      await row(target.id).evaluate(async button => { await Promise.allSettled(button.getAnimations().map(a => a.finished)); });
      expect((await row(target.id).boundingBox())!.width).toBeCloseTo(first.width);
      await see(panel).toHaveAttribute("data-thread-page", current);
      await page.mouse.up();
      await see(panel).toHaveAttribute("data-thread-page", target.id);
      await see(panel).toContainText("新的费用明细");
      await see(row(target.id)).toHaveAttribute("aria-current", "true");
      await see(row(target.id).locator(".mau-thread-dot")).toHaveCount(0);
      // Leave the list and it takes the live order again without changing the transcript.
      await page.mouse.move(0, 0);
      await expect.poll(async () => (await row(target.id).boundingBox())!.y).toBeGreaterThan(y);
      await see(panel).toHaveAttribute("data-thread-page", target.id);
      // A small trackpad slide or residual wheel event over the same title still counts.
      await row(current).click();
      await see(panel).toHaveAttribute("data-thread-page", current);
      await label.hover();
      const at = (await label.boundingBox())!;
      await page.mouse.down();
      await page.mouse.move(at.x + at.width / 2 + 12, at.y + at.height / 2);
      await page.mouse.wheel(0, 1);
      await page.mouse.up();
      await see(panel).toHaveAttribute("data-thread-page", target.id);
      // A focus transfer inside the app can end pointer tracking without cancelling the
      // browser's click. A real click on the same title must still select its transcript.
      await row(current).locator(".mau-roster-thread-name").hover();
      await page.mouse.down();
      await page.evaluate(() => {
        const frame = document.createElement("iframe");
        frame.id = "focus-transfer";
        frame.style.cssText = "position:fixed;right:0;top:0";
        document.body.append(frame);
        frame.contentWindow!.focus();
      });
      await page.mouse.up();
      await see(panel).toHaveAttribute("data-thread-page", current);
      await page.evaluate(() => document.getElementById("focus-transfer")!.remove());
      expect(errors).toEqual([]);
    }, 45_000);
}

it.skipIf(!built)("refreshes the roster once per restored socket and keeps the selected DM and draft", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  const sockets: WebSocketRoute[] = [];
  let loads = 0;
  await page.route("**/web/chats?*", route => { loads++; return route.continue(); });
  await page.routeWebSocket(/\/_agent-router\/v1\/web\/socket/, socket => {
    const server = socket.connectToServer();
    server.onMessage(message => {
      if (typeof message === "string" && message.includes('"hello"')) sockets.push(socket);
      socket.send(message);
    });
  });
  await openChat(page, f, f.agent.id);
  const draft = page.locator(".opengrove-question");
  await draft.fill("保留这段草稿");
  await expect.poll(() => sockets.length).toBe(1);
  expect(loads).toBe(1);
  // A restart waits for backoff. A renewed Access ticket can dial again immediately.
  for (const [index, code] of [1012, 4401].entries()) {
    const refreshed = page.waitForResponse("**/web/chats?*");
    await sockets[index]!.close({ code });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("mau:session-restored"));
      window.dispatchEvent(new Event("mau:session-restored"));
    });
    await (await refreshed).finished();
    await see(chip(page, f.agent.id)).toHaveAttribute("aria-current", "true");
    await see(draft).toHaveValue("保留这段草稿");
    expect(sockets).toHaveLength(index + 2);
    expect(loads).toBe(index + 2);
  }
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built).each(["immediate", "2h"] as const)("reading a report clears the partner dot in both tabs and another reply restores it (%s)", async retention => {
  const f = await partnersFixture(cleanup, { webRoot });
  if (retention !== "immediate") expect((await f.api("/preferences", { version: 0, changes: { "threads.autoHideDelegatedAfter": retention } }, "alice", undefined, "PATCH")).status).toBe(200);
  const scene = await partnerConversations(f);
  const id = f.record(scene.messageIds[0]!).sessionId!, failed = f.record(scene.messageIds[1]!).sessionId!;
  const { page, errors } = await browser(f), reader = await page.context().newPage();
  reader.on("pageerror", e => errors.push(e.message));
  await reader.emulateMedia({ colorScheme: "dark" });
  const dot = (tab: Page, thread = id) => tab.locator(`.mau-roster [data-thread-row="${thread}"] .mau-thread-dot`);
  const requests: string[] = [];
  page.context().on("request", req => { if (req.url().endsWith("/read")) requests.push(decodeURIComponent(req.url())); });
  await openChat(page, f, scene.trip.id);
  await see(dot(page)).toBeVisible();
  await see(page.locator(".mau-thread-entry .mau-thread-dot")).toBeVisible();
  if (process.env.MAU_SHOTS) await page.screenshot({ path: process.env.MAU_SHOTS + "/report-before.png" });
  const refreshes: string[] = [];
  page.on("request", req => { if (req.url().includes(`/agents/${scene.trip.id}/sessions`)) refreshes.push(req.url()); });
  await openChat(reader, f, scene.hub);
  await see(reader.locator(".room-chat-workspace-shell .room-message-stream")).toContainText("酒店订好了");
  await see(page.locator(".mau-thread-entry .mau-thread-dot")).toHaveCount(0);
  for (const tab of [page, reader]) {
    await see(dot(tab, failed)).toBeVisible();
    const row = tab.locator(`.mau-roster [data-thread-row="${id}"]`);
    if (retention === "immediate") await see(row).toHaveCount(0);
    else await see(row).toBeVisible();
    await see(dot(tab)).toHaveCount(0);
  }
  if (process.env.MAU_SHOTS) await reader.screenshot({ path: process.env.MAU_SHOTS + "/report-read.png" });
  expect(refreshes).toEqual([]);
  expect((await f.reply(scene.trip.id, id, "再确认一次房价", "price")).status).toBe(200);
  scene.end(await f.turnOf(scene.trip.id, 1), "房价有更新");
  await f.until(async () => (await f.thread(scene.trip.id, id)).some(e => e.kind === "message" && e.text === "房价有更新"), "new reply");
  for (const tab of [page, reader]) await see(dot(tab)).toBeVisible();
  if (process.env.MAU_SHOTS) await reader.screenshot({ path: process.env.MAU_SHOTS + "/report-new.png" });
  expect(requests.some(url => url.includes(id))).toBe(false);
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("a piece of work a partner was sent is a thread of its page: its first round where it began with one line that opens it, the thread in the main area, and a box to write in it", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const scene = await partnerConversations(f), title = tripMessage.split("\n")[0]!;
  const sessionId = f.record(scene.messageIds[0]!).sessionId!;
  const { page, errors } = await browser(f);
  await page.addInitScript(() => localStorage.setItem("mau.rosterWidth", "260"));
  await openChat(page, f, scene.trip.id);
  const main = page.locator(".mau-dropzone:not([data-thread-page]) .room-chat-stream"), panel = page.locator(`[data-thread-page="${sessionId}"]`), entry = main.locator(".mau-thread-entry");
  const listed = page.locator(`.mau-roster [data-thread-row="${sessionId}"]`), back = panel.getByRole("button", { name: "回到对话", exact: true });

  // Only the link is visible in the main conversation. The reply stays unread until its thread opens.
  await see(entry).toHaveCount(1);
  await see(main.locator("article.from-agent").filter({ has: page.locator(".mau-thread-entry") }).locator(".room-chat-author")).toHaveText("helper");
  await see(main).not.toContainText("明洞站前酒店");
  await see(entry.locator(".mau-thread-entry-title strong")).toHaveText(title);
  await see(entry.locator(".mau-thread-dot")).toHaveCount(1);
  await see(listed).toBeVisible();
  // A thread carries its own unread mark. Only the avatar strip needs it on the parent.
  await see(chip(page, scene.trip.id).locator(".mau-thread-dot")).toHaveCount(0);
  const markInRow = () => listed.evaluate(row => {
    const box = row.getBoundingClientRect(), mark = row.querySelector('[role="img"]')!.getBoundingClientRect();
    return mark.top >= box.top && mark.bottom <= box.bottom && mark.right <= box.right && mark.left > box.right - 48;
  });
  expect(await markInRow()).toBe(true);
  const seam = page.getByRole("separator", { name: "调整会话列表宽度" });
  await seam.press("ArrowLeft");
  await see(listed).toBeHidden();
  await see(chip(page, scene.trip.id).locator(".mau-thread-dot")).toBeVisible();
  await see(chip(page, scene.trip.id)).toBeVisible();
  await seam.press("ArrowRight");
  await see(listed).toBeVisible();
  await see(chip(page, scene.trip.id).locator(".mau-thread-dot")).toHaveCount(0);
  await entry.click();
  await see(panel).toContainText("明洞站前酒店");
  await back.click();
  await see(entry.locator(".mau-thread-dot")).toHaveCount(0);
  await see(listed).toHaveCount(0);

  // A new message from the sending partner reopens the archived thread without a page refresh.
  expect((await f.api(`/agents/${scene.trip.id}/sessions/${sessionId}/archive`, { archived: true })).status).toBe(200);
  await page.reload();
  await see(entry).toBeVisible();
  await see(listed).toHaveCount(0);
  let before = f.turns.length;
  await f.say(scene.hub, "问问加床的价格");
  const asking = await f.until(() => f.turns.slice(before).find((item) => item.agentId === scene.hub), "owner turn");
  expect(await asking.call("partners", { message: { to: "korea-trip", session: sessionId, text: "加一张床每晚多少钱？" } })).toMatchObject({ status: "sent", session: sessionId });
  const extra = await f.until(() => f.turns.slice(before).find((item) => item.agentId === scene.trip.id), "second round");
  await see(entry).toHaveCount(1);
  await see(entry.locator(".mau-thread-entry-title strong")).toHaveText(title);
  // While it runs, its line and its row under the partner carry the running mark.
  await see(entry.locator(".mau-thread-mark")).toHaveCount(1);
  await see(listed.locator(".mau-roster-thread-name")).toHaveText(title);
  await see(listed.locator(".mau-thread-mark")).toHaveCount(1);
  expect((await f.api(`/agents/${scene.trip.id}/sessions`)).data.data[0].archived).toBeFalsy();
  await seam.press("ArrowLeft");
  await see(chip(page, scene.trip.id).locator(".agent-pixel-avatar")).toHaveAttribute("data-state", "working");
  await seam.press("ArrowRight");
  await see(listed).toBeVisible();
  expect(await markInRow()).toBe(true);
  scene.end(extra, "加床每晚 150 元，需要提前一天说。"); scene.end(asking, "已经问了 korea-trip。");
  scene.end(await f.turnOf(scene.hub, 3), "加床每晚 150 元。");
  await see(main.locator(".room-chat-bubble", { hasText: "加床每晚 150 元，需要提前一天说。" })).toHaveCount(0);
  // Something new in it: a dot on its line and on its row under the partner. Nothing else announces it.
  await see(entry.locator(".mau-thread-dot")).toHaveCount(1);
  await see(listed.locator(".mau-thread-dot")).toHaveCount(1);
  await see(main.locator(".mau-thread-hint")).toHaveCount(0);
  await see(panel).toHaveCount(0);

  // Its row opens the thread in the main area, in place of the conversation: every round, and who it is with.
  await listed.click();
  await see(panel).toBeVisible();
  await see(panel.locator(".mau-chat-title strong")).toHaveText(title);
  await see(panel.locator(".mau-chat-title small")).toHaveText("helper 发起");
  await see(panel.locator(".mau-thread-rule")).toHaveCount(0);
  await see(panel).toContainText("明洞站前酒店"); await see(panel).toContainText("加床每晚 150 元，需要提前一天说。");
  await see(listed).toHaveAttribute("aria-current", "true");
  await see(listed.locator(".mau-thread-dot")).toHaveCount(0);

  // The owner writes in the thread: a turn of that session, with the owner's own words. The partner that opened the
  // thread gets no turn, and the conversation with this partner gets no message.
  before = f.turns.length;
  const box = panel.locator("textarea");
  await see(box).toHaveAttribute("placeholder", "在这个话题里回复…");
  await box.fill("要靠窗的房间。"); await box.press("Enter");
  const window = await f.until(() => f.turns.slice(before).find((item) => item.agentId === scene.trip.id), "the owner's round");
  expect(window.text).toBe("要靠窗的房间。");
  expect(window.body.sessionId).toBe(extra.body.sessionId);
  await see(panel.locator("article.from-user")).toHaveText("要靠窗的房间。");
  scene.end(window, "好，已经备注靠窗。");
  await see(panel).toContainText("好，已经备注靠窗。");
  await see(panel.locator("article.from-user")).toHaveCount(1);
  // The answer can stream before the turn closes. A reply during that interval would steer
  // the current turn and never exercise the lost /messages response below.
  await see(panel.getByRole("button", { name: "停止运行", exact: true })).toHaveCount(0, { timeout: 12_000 });
  expect(f.turns.slice(before).filter((item) => item.agentId === scene.hub)).toHaveLength(0);
  // It is open, so what arrives in it is read; the owner wrote in it a moment ago, so it stays under the partner.
  await see(listed.locator(".mau-thread-dot")).toHaveCount(0);
  await see(listed).toHaveText(title);
  await see(listed.locator(".mau-roster-preview")).toHaveCount(0);
  // Back in the conversation the owner's words are not there, and the thread is still one line.
  await back.click();
  await see(panel).toHaveCount(0);
  await see(main.locator("article.from-user")).toHaveCount(0);
  await see(entry).toHaveCount(1);
  await see(entry.locator(".mau-thread-dot")).toHaveCount(0);
  await entry.click();
  await see(panel).toBeVisible();

  // The answer to a reply is lost on its way back: the server took the reply, and the browser never hears over HTTP.
  // Because threads now share the unified LedgerClient outbox, the optimistic bubble settles cleanly once the ledger
  // event arrives over the socket — no duplicate turn and no text pushed back into the composer.
  before = f.turns.length;
  const ofTrip = (item: Turn) => item.agentId === scene.trip.id, replies = `**${f.workChat(scene.trip.id, sessionId)}/messages`;
  let sent = 0;
  const keys = new Set<string>();
  await page.route(replies, async (route) => { keys.add(route.request().postDataJSON().idempotencyKey); if (++sent > 1) return route.continue(); await route.fetch(); await route.abort(); });
  await box.fill("再加一份早餐。"); await box.press("Enter");
  const breakfast = await f.until(() => f.turns.slice(before).find(ofTrip), "the turn of the reply whose answer was lost");
  await see(box).toHaveValue("");
  await see(panel.locator("article.from-user")).toHaveText(["要靠窗的房间。", "再加一份早餐。"]);
  await page.unroute(replies);
  scene.end(breakfast, "已加早餐。");
  await see(panel).toContainText("已加早餐。");
  await see(panel.locator("article.from-user")).toHaveCount(2);
  await f.settle(600);
  expect(keys.size).toBe(1); expect(f.turns.slice(before).filter(ofTrip)).toHaveLength(1);

  // The session has grown large and nobody used it for a day: it goes on in a new context. On the page it is the same
  // thread, with a divider where the context changed, and the box writes in it as before.
  const useKey = `${scene.trip.id}:${sessionId}`;
  await f.until(async () => { await f.mau.completedTurns.tick(); return f.store((store) => store.get<SessionUse>("partner_session_use", useKey)?.turns === 4) || undefined; }, "four turns counted");
  f.store((store) => store.set("partner_session_use", useKey, { ...store.get<SessionUse>("partner_session_use", useKey)!, tokens: SPENT_TOKENS + 1, lastAt: new Date(Date.now() - 2 * SPENT_IDLE_MS).toISOString() }));
  await f.mau.partners.retire();
  await see(panel.locator('.mau-chat-divider[data-kind="window"]')).toHaveText("新对话");
  before = f.turns.length;
  await box.fill("退房能晚一点吗？"); await box.press("Enter");
  const late = await f.until(() => f.turns.slice(before).find(ofTrip), "the first turn of the new context");
  expect(late.text).toBe("退房能晚一点吗？");
  // A new context at the Host, told in one line where the earlier part is.
  expect(late.body.sessionId).not.toBe(extra.body.sessionId);
  // And, as every turn the owner starts in a thread, who the owner's other partners are.
  expect(late.told).toEqual({ continues: continuedText(sessionId, title), partners: expect.stringContaining("- helper:") });
  scene.end(late, "可以延到下午两点。");
  await see(panel).toContainText("可以延到下午两点。");
  await see(panel.locator("article.from-user")).toHaveCount(3);
  await see(panel).toContainText("明洞站前酒店");

  // The button in its header goes back to the conversation.
  await back.click();
  await see(panel).toHaveCount(0);
  await see(entry).toHaveCount(1);
  expect(tripAnswer).toContain("明洞站前酒店");
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("a long thread is read from its first round, and the page loads what is earlier when the reader comes to its top", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "trip") return turn.delivered ? "乐天、新罗、四季。" : `回复：${turn.text}`;
    if (turn.delivered?.results) return "已转达。";
    await turn.call("partners", { recruit: { name: "trip", duty: "负责首尔的行程" } });
    await turn.call("partners", { message: { to: "trip", title: "首尔酒店", text: "找三家首尔的酒店。" } });
    return "已问 trip。";
  });
  await f.say(f.agent.id, "找酒店");
  const record = await f.until(() => f.messages().find((message) => message.status === "returned"), "returned");
  const trip = f.partner("trip"), sessionId = f.record(record.id).sessionId!;
  // The owner writes fifteen more rounds in the thread: sixteen in all, more events than one page of a chat holds.
  for (let round = 2; round <= 16; round++)
    expect((await f.reply(trip.id, sessionId, `第 ${round} 轮的问题`, `round-${round}`)).status).toBe(200);
  // And then talks to the partner itself for a while: the thread began before the part of the conversation a page opens with.
  for (let message = 1; message <= 30; message++) await f.say(trip.id, `消息 ${message}`);
  await f.until(() => f.turns.filter((turn) => turn.agentId === trip.id).length === 46 || undefined, "every turn of trip", 40_000);
  await f.until(async () => (await f.answers(trip.id)).includes("回复：消息 30") || undefined, "the last answer");

  const { page, errors } = await browser(f);
  await openChat(page, f, trip.id);
  const stream = page.locator(".mau-dropzone:not([data-thread-page]) .room-message-stream"), entry = stream.locator(".mau-thread-entry"), panel = page.locator(`[data-thread-page="${sessionId}"]`);
  await see(stream).toContainText("回复：消息 30");
  // The page opens at its end, with the last part of the conversation. Nothing asks to be pressed for more.
  const bubbles = stream.locator("article.from-agent .room-chat-bubble");
  await see(stream.getByText("回复：消息 1", { exact: true })).toHaveCount(0);
  await see(bubbles.last()).toBeInViewport();
  await see(entry).toHaveCount(0);
  await see(page.getByRole("button", { name: "加载更早的消息" })).toHaveCount(0);
  // Coming to the top loads what is earlier, page after page, and leaves the reader where they were reading.
  const firstRead = (await bubbles.first().innerText()).trim(), read = stream.locator("article.from-agent").filter({ has: page.getByText(firstRead, { exact: true }) });
  // Where a message stands below the top of the stream. The reader goes to the top: where it stands then is taken at
  // once, before anything is loaded.
  const below = (toTop = false) => read.evaluate((element, toTop) => {
    const stream = element.closest(".room-message-stream")!;
    if (toTop) stream.scrollTop = 0;
    return Math.round(element.getBoundingClientRect().top - stream.getBoundingClientRect().top);
  }, toTop);
  const stood = await below(true);
  await see(bubbles.first()).not.toHaveText(firstRead);
  await see(stream.getByText(firstRead, { exact: true })).toBeInViewport();
  // The messages put before it take their height over several frames: it stands where it stood, then and afterwards.
  const moved = async () => Math.abs(await below() - stood);
  await expect.poll(moved).toBeLessThanOrEqual(2);
  await page.waitForTimeout(500);
  expect(await moved()).toBeLessThanOrEqual(2);
  for (let pass = 0; pass < 12 && await entry.count() === 0; pass++) { await stream.evaluate((element) => { element.scrollTop = 0; }); await page.waitForTimeout(300); }
  // The thread stands where it began, before the conversation that followed, as one line with its title.
  await see(entry).toHaveCount(1);
  await see(entry.locator(".mau-thread-entry-title strong")).toHaveText("首尔酒店");
  await see(stream.getByText("回复：消息 1", { exact: true })).toHaveCount(1);
  // Opened, it reads from its first round to its last.
  await entry.click();
  await see(panel.locator(".mau-chat-title small")).toHaveText("helper 发起");
  await see(panel.locator("article.from-user")).toHaveCount(15);
  await see(panel).toContainText("找三家首尔的酒店。"); await see(panel).toContainText("回复：第 2 轮的问题"); await see(panel).toContainText("回复：第 16 轮的问题");
  await panel.getByRole("button", { name: "回到对话", exact: true }).click();
  await page.locator(".room-header-search-button").click();
  await page.locator(".room-message-search-field input").fill("回复：第 2 轮的问题");
  await page.locator(".room-message-search-results button").first().click();
  await see(panel.getByText("回复：第 2 轮的问题", { exact: true }).last()).toBeInViewport();
  expect(errors).toEqual([]);
}, 120_000);

it.skipIf(!built)("opens a focused draft with /thread and creates a thread only after the first message", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  const openings: unknown[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/agents/" + f.agent.id + "/sessions")) openings.push(request.postDataJSON());
  });
  // A kernel command with the same name must not shadow the local action.
  await page.route("**/native/commands", route => route.fulfill({ json: { commands: [
    { name: "thread", description: "native command" }, { name: "plan", description: "plan" },
  ] } }));
  await openChat(page, f, f.agent.id);
  const header = page.locator(".mau-chat-header");
  await see(header.getByRole("button", { name: "搜索聊天记录" })).toBeVisible();
  await see(header.getByRole("button", { name: "新话题" })).toHaveCount(0);
  const main = page.getByRole("textbox", { name: "发送消息…" }), draft = page.locator('[data-thread-page="draft"]');
  const prefix = page.locator(".rooms-command-prefix");
  const input = draft.locator("textarea"), back = draft.getByRole("button", { name: "回到对话" });
  await main.fill("/");
  const commands = page.getByRole("listbox", { name: "斜杠命令" });
  await see(commands.getByRole("option", { name: /\/plan/ })).toBeVisible();
  await commands.getByRole("option", { name: /\/thread/ }).click();
  await see(prefix).toHaveText("thread");
  await see(main).toBeFocused();
  await see(draft).toHaveCount(0);
  await see(commands).toBeHidden();
  await main.press("Enter");
  await see(input).toBeFocused();
  await see(input).toHaveValue("");
  await back.click();
  await see(main).toHaveValue("");
  await main.fill("/thread");
  await page.locator(".opengrove-send").click();
  await see(input).toBeFocused();
  await back.click();
  await main.fill("/thread");
  await main.press("Enter");
  await see(prefix).toHaveText("thread");
  await see(main).toBeFocused();
  await see(main).toHaveValue("");
  // macOS WebKit needs a placeholder to draw the caret before the first argument.
  await see(main).toHaveAttribute("placeholder", " ");
  await see(draft).toHaveCount(0);
  await main.press("Enter");
  await see(input).toBeFocused();
  expect(f.turns).toHaveLength(0);
  expect(openings).toHaveLength(0);
  await input.fill("单独讨论新版导航");
  await input.press("Enter");
  const thread = page.locator('[data-thread-page^="ps-"]');
  await see(thread.locator("article.from-user")).toHaveText("单独讨论新版导航");
  await see(thread.locator("blockquote")).toHaveCount(0);
  expect(openings).toEqual([{ text: "单独讨论新版导航", key: expect.any(String) }]);
  await expect.poll(() => f.turns.length).toBe(1);
  expect(f.turns[0]!.text).not.toContain("/thread");
  await thread.getByRole("button", { name: "回到对话" }).click();
  await see(main).toHaveValue("");
  await see(page.locator(".room-chat-stream")).not.toContainText("/thread");
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("keeps command selection editable and routes an inline opening only to the new thread", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await page.route("**/native/commands", route => route.fulfill({ json: { commands: [
    { name: "goal", description: "Run until the goal is met" }, { name: "compact", description: "Compact the conversation" },
  ] } }));
  await openChat(page, f, f.agent.id);
  const main = page.locator(".opengrove-question"), prefix = page.locator(".rooms-command-prefix");
  await main.fill("/th");
  await main.press("Shift+Enter");
  await see(main).toHaveValue("/th\n");
  await main.fill("/go");
  await see(page.getByRole("option", { name: "/goal" })).toBeVisible();
  await main.press("Tab");
  await see(prefix).toHaveText("goal");
  await main.fill("保留文字");
  await main.press("Home");
  await main.press("Backspace");
  await see(prefix).toHaveCount(0);
  await see(main).toHaveValue("保留文字");
  await main.fill("/compact");
  await main.press("Enter");
  await see(prefix).toHaveText("compact");
  await main.press("Escape");
  await see(prefix).toHaveCount(0);
  await main.fill("/");
  await main.press("ArrowDown");
  await main.press("Enter");
  await see(prefix).toHaveText("thread");
  await see(main).toBeFocused();
  await main.fill("讨论首页");
  await main.press("Shift+Enter");
  await page.keyboard.insertText("看一下搜索框");
  await see(main).toHaveValue("讨论首页\n看一下搜索框");
  expect(f.turns).toHaveLength(0);
  await main.press("Enter");
  const thread = page.locator('[data-thread-page^="ps-"]');
  await see(thread.locator("article.from-user")).toHaveText("讨论首页\n看一下搜索框");
  await expect.poll(() => f.turns.length).toBe(1);
  expect(f.turns[0]!.text).not.toContain("/thread");
  await thread.getByRole("button", { name: "回到对话" }).click();
  await see(main).toHaveValue("");
  await see(prefix).toHaveCount(0);
  await main.fill("/goal");
  await main.press("Enter");
  await see(prefix).toHaveText("goal");
  await main.fill("完成校对");
  await main.press("Enter");
  await expect.poll(() => f.turns.at(-1)?.text).toBe("/goal 完成校对");
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("branches from the assistant's answer and quotes it in the new thread", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const answer = "把搜索框放到首页顶部。";
  f.respond(() => answer);
  await f.say(f.agent.id, "怎么改首页？");
  const { page } = await browser(f);
  await openChat(page, f, f.agent.id);
  const reply = page.locator("article.from-agent").filter({ hasText: answer }).last();
  await reply.click({ button: "right" });
  await page.getByText("从这条消息开话题", { exact: true }).click();
  const draft = page.locator('[data-thread-page="draft"]');
  await see(draft).toContainText(answer);
  await draft.locator("textarea").fill("继续讨论位置");
  await draft.locator("textarea").press("Enter");
  const thread = page.locator('[data-thread-page^="ps-"]');
  await see(thread).toContainText("继续讨论位置");
  await see(thread.locator("blockquote")).toContainText(answer);
}, 30_000);

const screen = { name: "screen.png", mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") };
const note = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("file content") };
const media = (file: typeof screen) => ({ name: file.name, mediaType: file.mimeType, data: file.buffer.toString("base64") });

it.skipIf(!built)("keeps touch controls visible and independently tappable without enlarging the icons", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const page = await instance.newPage({ locale: "zh-CN", reducedMotion: "reduce", isMobile: true, hasTouch: true,
    viewport: { width: 390, height: 844 }, extraHTTPHeaders: f.edgeHeaders() });
  await page.goto(f.base + "?agent=" + encodeURIComponent(f.agent.id));
  await see(page.locator(".opengrove-question")).toBeVisible();
  await page.locator("input[type=file]").setInputFiles([screen, note]);
  const remove = page.locator(".opengrove-attachment-remove");
  await see(remove).toHaveCount(2);
  // Probe the actual hit areas, including the gap between the mention and upload buttons.
  const checkTarget = async (button: Locator, size: number) => {
    expect(await button.boundingBox()).toMatchObject({ width: size, height: size });
    expect(await button.evaluate(el => {
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      return [-21, 0, 21].every(dx => [-21, 0, 21].every(dy =>
        document.elementFromPoint(x + dx, y + dy)?.closest("button") === el));
    })).toBe(true);
  };
  for (const button of await remove.all()) {
    await see(button).toHaveCSS("opacity", "1");
    await checkTarget(button, 22);
  }
  await checkTarget(page.locator(".opengrove-composer-at"), 32);
  await checkTarget(page.locator(".opengrove-composer-plus"), 32);
  await checkTarget(page.locator(".opengrove-send"), 32);
  const first = (await remove.first().boundingBox())!;
  await page.touchscreen.tap(first.x + first.width / 2 + 20, first.y + first.height / 2);
  await see(remove).toHaveCount(1);
  await remove.first().tap();
  await see(remove).toHaveCount(0);
}, 30_000);

it.skipIf(!built)("sends two pasted images via /thread, retries a file reply and keeps file-only drafts separate", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const main = page.locator(".opengrove-question"), panel = page.locator('[data-thread-page^="ps-"]');
  await main.fill("/thread 看看这两张图");
  await main.evaluate((box, png) => {
    const data = new DataTransfer();
    for (const name of ["one.png", "two.png"]) data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], name, { type: "image/png" }));
    box.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: data, cancelable: true }));
  }, screen.buffer.toString("base64"));
  await see(page.locator(".opengrove-attachment")).toHaveCount(2);
  await see(page.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  await main.press("Enter");
  const first = await f.turnOf(f.agent.id);
  expect(first.text).not.toContain("/thread");
  expect(first.body.attachments).toEqual(["one.png", "two.png"].map(name => ({ ...media(screen), name })));
  const images = panel.locator("article.from-user .mau-attachment-image img");
  await see(images).toHaveCount(2);
  await see.poll(() => images.evaluateAll(elements => elements.map(img => (img as HTMLImageElement).naturalWidth))).toEqual([1, 1]);
  const replies: string[] = [];
  let expired = true;
  await page.route("**/chats/obs*/messages", async route => {
    replies.push(route.request().postDataJSON().idempotencyKey);
    if (expired) return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    await route.continue();
  });
  await panel.locator("input[type=file]").setInputFiles(note);
  await see(panel.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  const reply = panel.locator("textarea");
  await reply.fill("也读一下这个文件");
  await reply.press("Enter");
  await see(reply).toHaveValue("");
  // Reject both the request and its keyed Access recovery before renewing the login.
  await see(panel.locator("article.from-user").last().getByRole("button", { name: "放弃" })).toBeVisible();
  expect(replies).toHaveLength(2);
  expired = false;
  await page.evaluate(() => { globalThis.dispatchEvent(new Event("mau:before-access-reload")); location.reload(); });
  await page.locator(".mau-thread-entry").click();
  const pendingReply = panel.locator("article.from-user").last();
  await see(pendingReply).toContainText("也读一下这个文件");
  await see(pendingReply).toContainText(note.name);
  await pendingReply.getByRole("button", { name: "重试" }).click();
  const next = await f.turnOf(f.agent.id, 1);
  expect(next.body.sessionId).toBe(first.body.sessionId);
  expect(next.body.attachments).toEqual([media(note)]);
  await see(panel.locator(".opengrove-attachment")).toHaveCount(0);
  expect(replies).toHaveLength(3);
  expect(new Set(replies).size).toBe(1);
  await see(panel.locator("article.from-user").last()).toContainText(note.name);
  await panel.getByRole("button", { name: "回到对话" }).click();
  await see(page.locator(".opengrove-attachment")).toHaveCount(0);
  await main.fill("/thread ");
  await main.press("Enter");
  const draft = page.locator('[data-thread-page="draft"]');
  await draft.locator("input[type=file]").setInputFiles(screen);
  await see(draft.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  await draft.locator("textarea").press("Enter");
  const only = await f.turnOf(f.agent.id, 2);
  expect(only.body.sessionId).not.toBe(first.body.sessionId);
  expect(only.body.attachments).toEqual([media(screen)]);
  await see(panel.locator(".mau-attachment-image")).toHaveCount(1);
  await see(panel.locator("article.from-user .room-chat-bubble")).toHaveCount(0);
  expect((await f.events(f.agent.id)).filter(event => event.kind === "message")).toHaveLength(0);
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("shows quoted images in the draft and the thread separately from a new file and sends both to Host", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await openChat(page, f, f.agent.id);
  const main = page.getByPlaceholder("发送消息…");
  await page.locator("input[type=file]").setInputFiles(screen);
  await see(page.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  await main.press("Enter");
  await f.turnOf(f.agent.id);
  await page.locator("article.from-user .mau-attachment-image").click({ button: "right" });
  await page.getByText("从这条消息开话题", { exact: true }).click();
  const draft = page.locator('[data-thread-page="draft"]');
  await see(draft.locator(".room-composer-reply img")).toBeVisible();
  await draft.locator("input[type=file]").setInputFiles(note);
  await see(draft.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  await draft.locator("textarea").fill("对比这张图和文件");
  await draft.locator("textarea").press("Enter");
  expect((await f.turnOf(f.agent.id, 1)).body.attachments).toEqual([media(screen), media(note)]);
  const panel = page.locator('[data-thread-page^="ps-"]'), image = panel.locator("blockquote .mau-attachment-image img");
  await see(image).toHaveCount(1);
  await see(panel.locator("article.from-user")).toContainText(note.name);
  await image.click();
  await see(page.getByRole("dialog", { name: screen.name }).locator("img")).toBeVisible();
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("shows thread operations under their own names in the conversation and the thread", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  await f.say(id, "检查版式");
  const first = await f.turnOf(id);
  const { session } = await first.call("threads", { open: { title: "版式" } });
  end(first, "转到话题处理。");
  const job = await f.turnOf(id, 1);
  await job.call("threads", { rename: "版式检查" });
  await f.say(id, "顺便看下进度，并补充检查字号");
  const update = await f.turnOf(id, 2);
  await update.call("threads", { status: session });
  await update.call("threads", { steer: session });
  end(update, "已转达。");
  end(job, "检查完成。");
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  const inspect = async (index: number, titles: string[]) => {
    const run = page.locator(".mau-run").nth(index);
    await run.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle").first().click();
    await see(run.locator(".thread-activity-row-title")).toHaveText(titles);
  };
  await see(page.locator(".mau-dropzone:not([data-thread-page]) .room-chat-stream")).not.toContainText("转到话题处理。");
  await see(page.locator(`.mau-thread-entry[data-thread="${session}"]`)).toHaveCount(1);
  await inspect(0, ["查看了话题进度", "已向话题转达补充"]);
  await page.locator(`.mau-thread-entry[data-thread="${session}"]`).click();
  await see(page.locator(`[data-thread-page="${session}"]`)).toContainText("检查完成。");
  await inspect(0, ["重命名了话题"]);
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("a partner handoff carries the owner's images and older openings recover them by turn even with identical text", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  const web = f.web(), dm = f.chat(id);
  await web.openDm(id);
  const files = await Promise.all(["first.png", "second.png", "unrelated.png"].map(name =>
    web.uploadAttachment(new Blob([new Uint8Array(screen.buffer)], { type: screen.mimeType }), name)));
  const text = "请开个话题看图";
  await web.send(dm, { text, idempotencyKey: "01JC9Z7Q4M0000000000000001", attachments: files.slice(0, 2).map(item => item.attachmentId) });
  const source = await f.turnOf(id);
  const { session } = await source.call("threads", { open: { title: "图片反馈" } });
  end(source, "已开话题");
  const moved = await f.turnOf(id, 1);
  expect(moved.body.attachments.map((file: { name: string }) => file.name)).toEqual(["first.png", "second.png"]);
  end(moved, "已收到");
  const opening = (await f.thread(id, session)).find(event => event.kind === "message")!;
  expect(opening).toMatchObject({ quotedAttachments: [{ name: "first.png" }, { name: "second.png" }] });
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  const entry = page.locator(`.mau-thread-entry[data-thread="${session}"]`), panel = page.locator(`[data-thread-page="${session}"]`);
  await entry.click();
  const names = () => panel.locator("blockquote img").evaluateAll(images => images.map(image => (image as HTMLImageElement).alt));
  await expect.poll(names).toEqual(["first.png", "second.png"]);

  // Simulate the text-only records written before thread attachments. The source stays unmodified.
  const ledger = (await f.service.runtime(id)).extension!.communication!.ledger;
  const { sourceEventId, ...old } = opening.display!.threadOpening!;
  expect(sourceEventId).toBeTruthy();
  ledger.annotate(opening.eventId, { body: { attachmentSource: null, display: { threadOpening: old } } });
  f.store(store => {
    const { sourceEventId: _, ...record } = store.get<Record<string, unknown>>("partner_sessions", session)!;
    store.set("partner_sessions", session, record);
  });
  await web.send(dm, { text, idempotencyKey: "01JC9Z7Q4M0000000000000002", attachments: [files[2]!.attachmentId] });
  end(await f.turnOf(id, 2), "第二条");
  await page.reload();
  await entry.click();
  await expect.poll(names).toEqual(["first.png", "second.png"]);
  expect(errors).toEqual([]);
}, 40_000);

it.skipIf(!built)("queues /discuss as a new turn while the host is busy", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  await f.say(id, "整理报告");
  const active = await f.turnOf(id);
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  await see(page.locator('.mau-run[aria-label="正在执行"]')).toBeVisible();
  const input = page.locator(".opengrove-question");
  const question = "要不要合并这两个菜单？";
  await input.fill("/discuss " + question);
  await input.press("Enter");
  await see(page.locator("article.from-user").last()).toContainText(question);
  expect(f.steers).toHaveLength(0);
  end(active);
  const discussion = await f.turnOf(id, 1);
  expect(discussion.text).toBe(question);
  expect(discussion.told.discussion).toContain("discuss operation of partners");
  end(discussion);
  expect(errors).toEqual([]);
}, 30000);

it.skipIf(!built)("starts /discuss inside an existing thread without opening another host thread", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  const owner = "@alice:example.test", participants = ["Blue", "Green"];
  const thread = await f.mau.partners.open(owner, id, "导航草图", "sketch");
  const first = await f.turnOf(id);
  for (const name of participants) await first.call("partners", { recruit: { name, duty: "Review layouts" } });
  end(first);
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  await page.locator(".mau-thread-entry").first().click();
  const panel = page.locator("[data-thread-page]"), input = panel.locator(".opengrove-question");
  await input.fill("/dis");
  await panel.getByRole("option", { name: "/discuss" }).click();
  const question = "哪种布局更好？";
  await input.fill(question);
  await input.press("Enter");
  const turn = await f.turnOf(id, 1);
  expect(turn.told.discussion).toContain("discuss operation of partners");
  expect(turn.text).toBe(question);
  const round = await turn.call("partners", { discuss: { participants } });
  expect(round.session).toBe(thread.id);
  expect(f.messages().map(m => m.ownerAsked)).toEqual([question, question]);
  expect(f.mau.partners.threads(owner, id).data).toHaveLength(1);
  end(turn);
  expect(errors).toEqual([]);
}, 30000);

it.skipIf(!built)("shows independent answers, pending peers and the review in a single host thread", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const slow = Promise.withResolvers<string>();
  const first = new Set<string>();
  let session = "";
  f.respond(async turn => {
    const name = f.name(turn.agentId);
    if (turn.agentId !== f.agent.id) {
      if (first.has(name)) return name + " 复核完成";
      first.add(name);
      if (name === "Green") await turn.call("partners", { roster: {} });
      return name === "Green" ? slow.promise : "建议暂时保留";
    }
    if (turn.delivered?.round === 2) return "最终建议：采用折中方案";
    if (turn.delivered?.round === 1) {
      await turn.call("partners", { discuss: { discussionId: turn.delivered.discussionId } });
      return "再听听双方意见。";
    }
    const participants = ["Blue", "Green"];
    for (const name of participants) await turn.call("partners", { recruit: { name, duty: "Product reviewer" } });
    session = (await turn.call("partners", { discuss: { participants, title: "导航设计", materials: ["./desktop.png"] } })).session;
    return "已邀请两位伙伴。";
  });
  const { page, errors } = await browser(f);
  await page.route("**/native/commands", route => route.fulfill({ json: { commands: [
    { name: "discuss", description: "native command" }, { name: "plan", description: "plan" },
  ] } }));
  await openChat(page, f, f.agent.id);
  const composer = page.locator(".opengrove-question");
  await composer.fill("/");
  await see(page.getByRole("option", { name: "/plan" })).toBeVisible();
  const option = page.getByRole("option", { name: /\/discuss/ });
  await see(option).toHaveCount(1);
  await option.click();
  await see(page.locator(".rooms-command-prefix")).toHaveText("discuss");
  await composer.press("Enter");
  await see(composer).toHaveValue("");
  expect(f.turns).toHaveLength(0);
  const question = "请 Blue 和 Green 看看。\n这两个区域应该合并吗？";
  await composer.fill(question);
  await composer.press("Enter");
  await f.until(() => session && f.messages().some(m => m.status === "settled"), "first");
  const leader = await f.turnOf(f.agent.id);
  expect(leader.text).toBe(question);
  expect(leader.told.discussion).toContain("discuss operation of partners");
  await see(page.locator(".mau-thread-entry")).toHaveCount(1);
  // The roster may preview the last reply. The transcript shows the handoff under its exact source.
  const conversation = page.locator(".mau-dropzone:not([data-thread-page]) .room-chat-stream");
  await see(conversation).not.toContainText("已邀请两位伙伴。");
  await see(conversation.locator(".mau-thread-entry").locator("..")).toContainText(question.split("\n")[0]!);
  for (const peer of f.turns.filter(turn => turn.agentId !== f.agent.id)) {
    expect(peer.delivered!.message).toContain("用户：" + question);
    expect(peer.delivered!.message).not.toContain("/discuss");
    expect(peer.told.discussion).toBeUndefined();
  }
  await page.locator(`.mau-thread-entry[data-thread="${session}"]`).click();
  const panel = page.locator(`[data-thread-page="${session}"]`);
  const peers = panel.locator('article[data-room-message-id^="peer:"]');
  await see(peers).toHaveCount(2);
  await see(peers.locator(".room-chat-author")).toHaveText(["Blue", "Green"]);
  const working = peers.filter({ hasText: "Green" }).locator(".mau-run");
  await see(working).toHaveAttribute("aria-label", "正在执行");
  const activity = working.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle").first();
  await activity.click();
  await see(activity).toHaveAttribute("aria-expanded", "true");
  await see(panel).not.toContainText("等待回复");
  await see(panel).toContainText("建议暂时保留");
  const host = panel.locator('article[data-room-message-id^="host:"]');
  await see(host).toContainText("./desktop.png");
  await see(host.locator(".room-chat-author")).toHaveText("helper");
  await see(host.locator(".agent-pixel-avatar").first()).toBeVisible();
  await see(panel).not.toContainText("主持人补充");
  await see(panel).not.toContainText("彼此不可见");
  slow.resolve("我建议合并");
  await f.until(async () => (await f.thread(f.agent.id, session)).some(e => e.kind === "message" && e.text.includes("最终建议")), "summary");
  await see(panel).toContainText("最终建议");
  await see(panel).toContainText("Green 复核完成");
  await see(panel).toContainText("Blue 复核完成");
  await see(panel).not.toContainText("等待回复");
  await see(panel.locator('[data-kind="discussion"]')).toHaveCount(0);
  await see(peers).toHaveCount(4);
  await see(peers.locator(".mau-run")).toHaveCount(4);
  await see(activity).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await page.locator(`.mau-thread-entry[data-thread="${session}"]`).click();
  await see(peers.locator(".mau-run")).toHaveCount(4);
  await see(host).toHaveCount(1);
  await see(panel).not.toContainText("交叉评议");
  expect(errors).toEqual([]);
}, 45000);

it.skipIf(!built)("keeps long thread titles and toolbars inside the chat, archives, undoes and restores from history", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  const text = "请整理两个项目的界面验收清单，分别列出桌面、平板、手机的布局和消息同步检查项。".repeat(3);
  await f.say(id, text);
  const source = await f.turnOf(id);
  const { session } = await source.call("threads", { open: { title: text } });
  end(source, "已建话题");
  const task = await f.turnOf(id, 1);
  const { page, errors } = await browser(f);
  await page.setViewportSize({ width: 1120, height: 800 });
  await openChat(page, f, id);
  const row = page.locator(`[data-thread-row="${session}"]`), archive = page.getByRole("button", { name: /^归档话题 ·/ });
  const entry = page.locator(`.mau-thread-entry[data-thread="${session}"]`), stream = page.locator(".room-message-stream");
  const article = page.locator("article.from-user").filter({ has: entry });
  await see(row.locator(".mau-thread-mark")).toBeVisible();
  await see(archive).toHaveCount(0);
  await see(article).toBeVisible();
  // The resize handle occupies the same single inset as the gap beside the navigation rail.
  const layout = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const rail = rect(".app-switch"), list = rect(".mau-roster"), chat = rect(".mau-stage > .rooms-view");
    return [rail.left, list.left - rail.right, list.width, chat.left - list.right, rect(".mau-roster-resizer").width, innerWidth - chat.right];
  });
  const [outer, railGap, , chatGap, handle, right] = layout;
  expect(outer).toBeGreaterThan(0);
  for (const gap of [railGap, chatGap, handle, right]) expect(Math.abs(gap! - outer!)).toBeLessThan(1);
  const overflow = () => stream.evaluate(el => el.scrollWidth - el.clientWidth);
  await expect.poll(overflow).toBe(0);
  expect(await entry.locator("strong").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await article.hover();
  const toolbar = article.locator(".room-message-toolbar");
  await see(toolbar).toHaveAttribute("data-placement", "top");
  await see(toolbar).toBeVisible();
  await expect.poll(() => toolbar.evaluate(el => el.getBoundingClientRect().top - el.closest(".room-message-stream")!.getBoundingClientRect().top)).toBeGreaterThan(3);
  await expect.poll(overflow).toBe(0);
  end(task, "清单已完成");
  await see(row.locator(".mau-thread-dot")).toBeVisible();
  await see(chip(page, id).locator(".mau-thread-dot")).toHaveCount(0);
  const dot = row.locator(".mau-thread-dot");
  await dot.hover();
  await see(archive).toHaveCSS("opacity", "1");
  await see(dot).toBeVisible();
  await archive.click();
  await see(row).toHaveCount(0);
  await see(entry.locator(".mau-thread-dot")).toHaveCount(0);
  await see(chip(page, id).locator(".mau-thread-dot")).toHaveCount(0);
  const undo = page.getByRole("button", { name: "撤销", exact: true });
  await see(undo).toBeVisible();
  await expect.poll(() => undo.evaluate(el => {
    const toast = el.closest(".toast")!.getBoundingClientRect();
    const header = document.querySelector(".mau-chat-header")!.getBoundingClientRect();
    const composer = document.querySelector(".opengrove-composer")!.getBoundingClientRect();
    const first = document.querySelector(".room-chat-bubble")!.getBoundingClientRect();
    return toast.top > header.bottom && toast.bottom <= first.top && toast.bottom < composer.top
      && toast.right <= innerWidth && toast.left >= 0;
  })).toBe(true);
  await undo.click();
  await see(row).toBeVisible();
  await row.hover();
  await archive.click();
  await see(row).toHaveCount(0);
  await page.reload();
  await see(entry).toBeVisible();
  await see(row).toHaveCount(0);
  await entry.click();
  await see(page.locator("[data-thread-page]")).toContainText("清单已完成");
  await see(page.locator("[data-thread-page] .mau-chat-title small")).toContainText("已归档");
  await see(row).toHaveCount(0);
  await page.getByRole("button", { name: "取消归档" }).click();
  await see(row).toBeVisible();
  await see(page.getByRole("button", { name: "取消归档" })).toHaveCount(0);
  expect(errors).toEqual([]);
}, 45_000);

it.skipIf(!built)("falls back to the partner on a failed thread listing and drops archived unread from the avatar strip", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  const { data } = await f.api(`/agents/${id}/sessions`, { text: "未读归档测试", key: "unread-archive" });
  end(await f.turnOf(id), "有新回复");
  await f.until(async () => (await f.web().chat(data.chatId)).unread > 0, "unread reply");
  const { page, errors } = await browser(f);
  await page.addInitScript(() => localStorage.setItem("mau.rosterWidth", "260"));
  const sessions = `**/agents/${id}/sessions`;
  let failed = 0;
  await page.route(sessions, route => { failed++; return route.fulfill({ status: 503, json: { error: "request_failed" } }); });
  await openChat(page, f, id);
  const mark = chip(page, id).locator(".mau-thread-dot"), row = page.locator(`[data-thread-row="${data.id}"]`);
  await expect.poll(() => failed).toBeGreaterThan(0);
  await see(row).toHaveCount(0);
  await see(mark).toBeVisible();
  await page.unroute(sessions);
  await page.reload();
  await see(row.locator(".mau-thread-dot")).toBeVisible();
  await see(mark).toHaveCount(0);
  const seam = page.getByRole("separator", { name: "调整会话列表宽度" });
  await seam.press("ArrowLeft");
  await see(row).toBeHidden();
  await see(mark).toBeVisible();
  await seam.press("ArrowLeft");
  const badge = page.locator(".mau-chat-figure .mau-badge");
  await see(badge).toBeVisible();
  await see(badge).toHaveCSS("color", "rgb(255, 255, 255)");
  await see(badge).toHaveCSS("font-weight", "600");
  await see(badge).toHaveCSS("background-color", /rgb\((91, 91, 214|101, 99, 226)\)/);
  await page.locator(".mau-chat-title[data-roster-away]").click();
  await row.hover();
  await page.getByRole("button", { name: /^归档话题 ·/ }).click();
  await see(row).toHaveCount(0);
  await seam.press("ArrowLeft");
  await see(page.locator('.mau-roster[data-mode="strip"]')).toBeVisible();
  await see(mark).toHaveCount(0);
  expect((await f.web().chat(data.chatId)).unread).toBe(0);
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("opens a cross-partner thread independently of the index, preserves it on snapshot and offers updates without reload", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), scene = await partnerConversations(f);
  const { page, errors } = await browser(f);
  const id = f.record(scene.messageIds[0]!).sessionId!, agent = scene.trip.id, chatId = "obs:" + agent + ":" + id;
  const row = page.locator(`[data-thread-row="${id}"]`), panel = page.locator(`[data-thread-page="${id}"]`);
  let socket: WebSocketRoute | undefined, lists = 0, snapshots = 0, navigation = 0;
  await page.routeWebSocket(/\/_agent-router\/v1\/web\/socket/, route => { route.connectToServer(); socket = route; });
  // Only the hot list succeeds. The DM index and the transcript are independent requests.
  await page.route(`**/agents/${agent}/sessions`, route => ++lists === 1 ? route.continue()
    : route.fulfill({ status: 503, json: { error: "request_failed" } }));
  const first = Promise.withResolvers<void>(), earlier = Promise.withResolvers<void>();
  let paging = false;
  await page.route(`**/web/chats/${encodeURIComponent(chatId)}/events*`, async route => {
    if (route.request().url().includes("before=")) {
      paging = true;
      await earlier.promise;
      return route.continue();
    }
    if (++snapshots === 1) {
      await first.promise;
      return route.fulfill({ status: 500, json: { error: "request_failed" } });
    }
    // A long history whose newest page starts after the user input.
    const response = await route.fetch(), json = await response.json();
    json.events = json.events.slice(1);
    json.olderCursor = json.events[0].seq;
    await route.fulfill({ response, json });
  });
  // Keep the booking unread. Opening the reporting hub would read it and hide its row.
  await openChat(page, f, scene.visa.id);
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigation++; });
  await row.click();
  try {
    await see(panel.locator(".mau-chat-title")).toContainText("首尔");
    await see(panel.getByRole("status", { name: "加载中…" })).toBeVisible();
    await expect.poll(() => lists).toBeGreaterThan(1);
    first.resolve();
    await see(panel.getByRole("alert")).toContainText("话题消息加载失败");
    await panel.getByRole("button", { name: "重试" }).click();
    await expect.poll(() => paging).toBe(true);
    await see(panel).toContainText("明洞站前酒店");
  } finally { first.resolve(); earlier.resolve(); }
  await page.unroute(`**/agents/${agent}/sessions`);
  await see(panel).toContainText("订 10 月 3 日到 6 日首尔的酒店");
  const original = await panel.elementHandle(), composer = panel.locator(".opengrove-question");
  await composer.fill("保留草稿");
  const refreshed = page.waitForResponse(r => decodeURIComponent(new URL(r.url()).pathname).endsWith("/" + chatId + "/events"));
  socket!.send(JSON.stringify({ type: "event", event: "snapshot_required", data: { chatId, reason: "gap_too_large" } }));
  await refreshed;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await original!.evaluate(el => el.isConnected)).toBe(true);
  await see(composer).toHaveValue("保留草稿");
  await see(panel).toContainText("订 10 月 3 日到 6 日首尔的酒店");
  await composer.fill("");
  await panel.locator(".mau-chat-title").click();
  // The 503 may still be recovering. The watcher deliberately ignores foreground events until online.
  let checks = 0;
  await page.route("**/version.json", route => { checks++; return route.fulfill({ json: { buildId: "updated" } }); });
  await expect.poll(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return checks;
  }).toBeGreaterThan(0);
  await see(page.getByRole("button", { name: "刷新页面", exact: true })).toBeVisible();
  expect(navigation).toBe(0);
  await see(panel).toContainText("明洞站前酒店");
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("wraps long code in a Markdown list and can scroll it without widening the reply or chat", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  await f.say(id, "举个例子");
  const line = "输入 ──▶ 输出 " + "x".repeat(220);
  end(await f.turnOf(id), ["示例", "", "- 处理流程", "  ```text", "  " + line, "  ```"].join("\n"));
  const { page, errors } = await browser(f);
  const block = page.locator(".room-chat-bubble .thread-md-list li .thread-code-block");
  const code = block.locator("pre");
  const toggle = block.getByRole("button", { name: "自动换行" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 840 });
    await openChat(page, f, id);
    await see(code).toBeVisible();
    await see(toggle).toHaveAttribute("aria-pressed", "true");
    expect(await code.evaluate(pre => pre.scrollWidth - pre.clientWidth)).toBeLessThanOrEqual(1);
    await toggle.click();
    await see(toggle).toHaveAttribute("aria-pressed", "false");
    const layout = await code.evaluate(pre => {
      const content = pre.closest(".room-chat-content")!, stream = pre.closest(".room-message-stream")!;
      pre.scrollLeft = pre.scrollWidth;
      return { codeScroll: pre.scrollLeft, reply: content.scrollWidth - content.clientWidth, chat: stream.scrollWidth - stream.clientWidth };
    });
    expect(layout.codeScroll).toBeGreaterThan(0);
    expect(layout.reply).toBeLessThanOrEqual(1);
    expect(layout.chat).toBeLessThanOrEqual(1);
    await toggle.click();
    expect(await code.evaluate(pre => pre.scrollWidth - pre.clientWidth)).toBeLessThanOrEqual(1);
    expect(await code.textContent()).toBe(line);
  }
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("highlights fenced code and copies only the original text with its indentation", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  await f.say(id, "给个示例");
  const source = 'def greet():\n    return "<b>hello</b>"  \n';
  end(await f.turnOf(id), ["`inline`", "```python", source, "```", "```json", '{"ready": true}', "```"].join("\n"));
  const { page, errors } = await browser(f);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
  }));
  await openChat(page, f, id);
  const blocks = page.locator(".room-chat-bubble .thread-code-block");
  await see(blocks).toHaveCount(2);
  await see(page.locator(".thread-md-inline-code")).toHaveText("inline");
  await see(blocks.first().locator(".thread-code-lang")).toHaveText("python");
  await see(blocks.first().locator(".tok-keyword").first()).toHaveText("def");
  await see(blocks.last().locator(".tok-bool")).toHaveText("true");
  expect(await blocks.first().locator("code").textContent()).toBe(source);
  await blocks.first().getByRole("button", { name: "自动换行" }).click();
  await see(blocks.last().getByRole("button", { name: "自动换行" })).toHaveAttribute("aria-pressed", "true");
  await blocks.first().getByRole("button", { name: "复制代码" }).click();
  await see(blocks.first().getByRole("status")).toHaveText("已复制");
  expect(await page.locator("body").getAttribute("data-copied")).toBe(source);
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("keeps a single link in a sentence inline and wraps a long URL within its bubble", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  await f.say(id, "发两个链接");
  end(await f.turnOf(id), "请参阅[项目说明](https://example.test/readme)再确认。\n\nhttps://example.test/" + "a".repeat(180));
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  const links = page.locator(".room-chat-bubble .thread-md-link");
  await see(links).toHaveCount(2);
  await see(links.first()).toHaveCSS("display", "inline");
  await see(links.last()).toHaveCSS("overflow-wrap", "anywhere");
  expect(await links.last().evaluate(el => {
    const paragraph = el.closest(".thread-md-p")!;
    return el.getClientRects().length > 1 && paragraph.scrollWidth <= paragraph.clientWidth + 1;
  })).toBe(true);
  expect(errors).toEqual([]);
}, 30_000);

it.skipIf(!built)("unifies failed-attachment blocking, thread stop/withdraw, slash command guard, search and file preview", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), id = f.agent.id;
  const { page, errors } = await browser(f);
  await openChat(page, f, id);

  // 1. Main chat: a failed attachment blocks sending and keeps both text and failed attachment intact.
  await page.route("**/_agent-router/v1/web/attachments", async route => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "upload_failed" }) });
  });
  const mainBox = page.locator(".mau-dropzone:not([data-thread-page]) textarea");
  await page.locator(".mau-dropzone:not([data-thread-page]) input[type=file]").setInputFiles({
    name: "broken.txt", mimeType: "text/plain", buffer: Buffer.from("broken"),
  });
  await see(page.locator(".mau-attachment-error")).toBeVisible();
  await mainBox.fill("带失败附件不能发送");
  await mainBox.press("Enter");
  await see(mainBox).toHaveValue("带失败附件不能发送");
  await page.locator('.toast[data-kind="error"] .toast-close').click();
  await see(page.locator(".mau-attachment-error")).toBeVisible();
  expect(f.turns.length).toBe(0);
  await page.unroute("**/_agent-router/v1/web/attachments");
  await page.locator(".mau-attachment-error").getByRole("button", { name: "移除" }).click();
  await mainBox.fill("");

  // 2. Open a thread with a text file attachment and verify thread parity.
  await page.locator(".mau-dropzone:not([data-thread-page]) input[type=file]").setInputFiles({
    name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Thread Note\nHello unified UI"),
  });
  await see(page.getByText("附件上传完成后才能发送。")).toHaveCount(0);
  await mainBox.fill("/thread 帮我看看这个笔记");
  await mainBox.press("Enter");
  const first = await f.turnOf(id, 0);
  const panel = page.locator('[data-thread-page^="ps-"]');
  await see(panel).toBeVisible();

  // 3. Thread shows search button and file preview opens beside the thread without closing it.
  await see(panel.locator(".room-header-search-button")).toBeVisible();
  await panel.getByText("notes.md").click();
  await see(page.locator(".mau-side-view")).toContainText("Hello unified UI");
  await see(panel).toBeVisible();
  await page.locator(".mau-side-close").click();

  // 4. Thread exposes both the left leading orb stop control and the composer stop button.
  await see(panel.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  await see(panel.getByRole("button", { name: "停止运行" })).toBeVisible();
  await panel.getByRole("button", { name: "停止运行" }).click();
  end(first, "已停止");

  // 5. Unsupported /new command in thread is intercepted locally instead of being sent to the model.
  const turnsBefore = f.turns.length;
  const threadBox = panel.locator("textarea");
  await threadBox.fill("/new");
  await threadBox.press("Enter");
  await see(page.getByText(/话题内不支持 \/new/)).toBeVisible();
  await f.settle(300);
  expect(f.turns.length).toBe(turnsBefore);

  // 6. Send a follow-up in the thread and verify owner message withdrawal works in threads.
  await threadBox.fill("准备撤回的补充");
  await threadBox.press("Enter");
  const second = await f.turnOf(id, 1);
  end(second, "收到补充");
  const userMsg = panel.locator("article.from-user").last();
  await see(userMsg).toContainText("准备撤回的补充");
  await userMsg.click({ button: "right" });
  await page.getByText("撤回", { exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "撤回" }).click();
  await see(userMsg).toContainText("消息已撤回");
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("retries a steer with the same key, preserves the new draft and queues behind B", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), end = f.hold(), agent = f.agent.id;
  const thread = await f.mau.partners.open("@alice:example.test", agent, "第一轮", "first");
  const a = await f.turnOf(agent);
  const { page, errors } = await browser(f);
  const panel = page.locator('[data-thread-page="' + thread.id + '"]');
  await openChat(page, f, agent);
  await page.locator('[data-thread-row="' + thread.id + '"]').click();
  await see(panel.getByRole("button", { name: "停止运行", exact: true })).toBeVisible();
  const input = panel.locator("textarea");
  const send = async (text: string) => { await input.fill(text); await input.press("Enter"); };
  const route = "**/chats/obs*/turns/*/steer";
  const keys: string[] = [];
  const releaseFirst = Promise.withResolvers<void>();
  const releaseTimeout = Promise.withResolvers<void>();
  let firstSeen = false;
  await page.route(route, async request => {
    const { text, idempotencyKey } = request.request().postDataJSON();
    if (text === "这条补充给当前任务") {
      firstSeen = true;
      await releaseFirst.promise;
      return request.continue();
    }
    keys.push(idempotencyKey);
    if (keys.length === 1) {
      await releaseTimeout.promise;
      return request.fulfill({ status: 503, json: { error: "request_timeout" } });
    }
    await request.continue();
  });
  // Send a second supplement while the first is still awaiting its receipt.
  // Hold its 503 until the new draft is present so the retry cannot win the race.
  try {
    await send("这条补充给当前任务");
    await see.poll(() => firstSeen).toBe(true);
    await see(panel.locator("article.from-user").last()).toContainText("这条补充给当前任务");
    await send("回执未知的补充");
    await see.poll(() => keys.length).toBe(1);
    await input.fill("新草稿");
    releaseFirst.resolve();
    await see.poll(() => f.steers).toEqual([{ runId: a.runId, input: "这条补充给当前任务" }]);
  } finally {
    releaseFirst.resolve();
    releaseTimeout.resolve();
  }
  await see.poll(() => f.steers).toEqual([
    { runId: a.runId, input: "这条补充给当前任务" },
    { runId: a.runId, input: "回执未知的补充" },
  ]);
  expect(keys).toEqual([expect.any(String), keys[0]]);
  await see(input).toHaveValue("新草稿");
  await see(panel.locator("article.from-user").filter({ hasText: "回执未知的补充" })).toHaveCount(1);
  await page.unroute(route);
  await f.reply(agent, thread.id, "第二轮", "b");
  await see(panel.getByText("排队中", { exact: true })).toBeVisible();
  await send("第三轮");
  await see(panel.getByText("排队中", { exact: true })).toHaveCount(2);
  expect(f.steers).toHaveLength(2);
  await panel.getByRole("button", { name: "停止运行", exact: true }).click();
  const b = await f.turnOf(agent, 1);
  expect(b.text).toBe("第二轮");
  expect(f.runs.get(a.runId)?.record.status).toBe("cancelled");
  end(b, "处理完成");
  const c = await f.turnOf(agent, 2);
  expect(c.text).toBe("第三轮");
  end(c, "完成");
  expect(errors).toEqual([]);
}, 60_000);

it.skipIf(!built)("resumes a long running thread without painting a partial backlog or rewinding its cursor", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
  await f.say(id, "主对话");
  await f.turnOf(id);
  f.hold();
  const thread = await f.mau.partners.open("@alice:example.test", id, "长任务进度", "long");
  const {runId} = await f.turnOf(id, 1);
  const {page, errors} = await browser(f);
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const panel = page.locator('[data-thread-page="' + thread.id + '"]');
  const row = page.locator('[data-thread-row="' + thread.id + '"]');
  const cursors: number[] = [], limits = new Set<number>();
  const first = Promise.withResolvers<void>(), later = Promise.withResolvers<void>();
  let latest = 6448;
  await page.route(/\/communication\/runs\/[^/]+\/events\?/, async route => {
    const query = new URL(route.request().url()).searchParams;
    const after = Number(query.get("after")), limit = Number(query.get("limit"));
    limits.add(limit);
    cursors.push(after);
    if (after === 1000) await first.promise;
    if (after === 7448) await later.promise;
    const cursor = Math.min(after + limit, latest);
    const events = Array.from({length: cursor - after}, (_, i) => {
      const sequence = after + i + 1;
      const text = sequence === 1000 ? "开始" : sequence === 6448 ? " · 已追平" : sequence === 7448 ? " · 处理中" :
        sequence === 8648 ? " · 新进度" : "";
      const event = text ? {runId, type: "assistant.delta", text} :
        {runId, type: "native.notification", notification: {method: "thread/readState/changed", params: {}}};
      return {sequence, event};
    });
    await route.fulfill({json: {events, cursor, hasMore: cursor < latest, historyTruncated: false, liveGap: false}});
  });
  try {
    await openChat(page, f, id);
    await row.click();
    await expect.poll(() => cursors.includes(1000)).toBe(true);
    await see(panel).not.toContainText("开始");
    first.resolve();
    await see(panel).toContainText("开始 · 已追平", {timeout: 15000});
    expect(cursors.slice(0, 7)).toEqual([0, 1000, 2000, 3000, 4000, 5000, 6000]);
    await chip(page, id).click();
    await see(panel).toHaveCount(0);
    latest = 8648;
    const resumed = cursors.length;
    await row.click();
    await expect.poll(() => cursors.includes(7448)).toBe(true);
    expect(cursors[resumed]).toBe(6448);
    await see(panel).toContainText("开始 · 已追平");
    await see(panel).not.toContainText("处理中");
    later.resolve();
    await see(panel).toContainText("开始 · 已追平 · 处理中 · 新进度");
    await chip(page, id).click();
    await see(panel).toHaveCount(0);
    const again = cursors.length;
    await row.click();
    await see(panel).toContainText("开始 · 已追平 · 处理中 · 新进度");
    await expect.poll(() => cursors[again]).toBe(8648);
    await expect.poll(() => cursors[again+1], {timeout: 4000}).toBe(8648);
    expect(cursors.filter(cursor=>cursor === 0)).toHaveLength(1);
    expect([...limits]).toEqual([1000]);
    expect(errors).toEqual([]);
    if (process.env.MAU_SHOTS) {
      await page.screenshot({path: process.env.MAU_SHOTS + "/resume.png"});
      writeFileSync(process.env.MAU_SHOTS + "/resume.json", JSON.stringify({limits: [...limits], cursors, errors}));
    }
  } finally {
    first.resolve();
    later.resolve();
  }
}, 45000);

it.skipIf(!built)("folds long pastes per thread and sends the original text, with a read-only live delegation", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  const owner = "@alice:example.test";
  const thread = await f.mau.partners.open(owner, id, "核对本周进展", "review");
  const first = await f.turnOf(id);
  await first.call("partners", { recruit: { name: "数据分析师", duty: "检查数据" } });
  await first.call("partners", { message: { to: "数据分析师", title: "数据检查", text: "核对本周数据" } });
  const child = await f.turnOf(f.partner("数据分析师").id);
  expect(f.mau.partners.threads(owner, id).data[0]?.delegated?.[0]?.active).toHaveLength(1);
  end(first, "已请数据分析师核对本周数据。");
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  await page.locator(`[data-thread-row="${thread.id}"]`).click();
  const panel = page.locator(`[data-thread-page="${thread.id}"]`), editor = panel.locator("textarea");
  await see(panel.locator(".mau-run[data-run-id]")).toHaveCount(2);
  await see(panel.getByRole("button", { name: "停止运行", exact: true })).toHaveCount(0);
  const paste = (text: string) => editor.evaluate((node, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    return node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  const card = panel.locator("[data-clip]");
  // An uncancelled paste leaves insertion to the browser.
  for (const value of ["字".repeat(3000), "🙂".repeat(3000), Array(39).fill("行").join("\r\n")]) {
    expect(await paste(value)).toBe(true);
    await see(card).toHaveCount(0);
  }
  for (const value of ["字".repeat(3001), "🙂".repeat(3001), "字".repeat(100_000)]) {
    expect(await paste(value)).toBe(false);
    await see(card).toHaveCSS("height", "54px");
    await card.locator(".opengrove-attachment-remove").click();
    await see(card).toHaveCount(0);
  }
  const text = Array.from({ length: 40 }, (_, i) => `第${i + 1}行`).join("\n");
  expect(await paste(text)).toBe(false);
  await card.locator(".mau-clip-view").click();
  await see(page.locator(".mau-preview-text")).toHaveText(text);
  await page.keyboard.press("Escape");
  await editor.fill("请补充以下内容");
  await editor.press("Enter");
  const followup = await f.turnOf(id, 1);
  expect(followup.text).toBe("请补充以下内容\n\n" + text);
  await see(card).toHaveCount(0);
  end(followup);
  end(child);
  expect(errors).toEqual([]);
}, 60000);

it.skipIf(!built)("reads real completed-turn usage in the composer and switches settings filters without polling", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  const thread = await f.mau.partners.open("@alice:example.test",id, "核对周报中的数据", "usage");
  const first = await f.turnOf(id);
  const run = f.runs.get(first.runId)!;
  const at = Date.now();
  Object.assign(run.record, { createdAt: new Date(at-1938000).toISOString(), finishedAt: new Date(at).toISOString() });
  run.events.push({ type: "session.bound", threadId: "weekly" },
    {type:"usage", scope:"session", threadId:"weekly", contextUsed:228000, contextSize:400000},
    {type:"usage", scope:"turn", inputTokens:172000, cachedInputTokens:3828000, outputTokens:309040});
  end(first,"已核对各项数据。");
  await f.until(async () => {
    await f.mau.completedTurns.tick();
    return f.store(store => store.get<SessionUse>("partner_session_use", id + ":" + thread.id));
  }, "completed usage");
  expect((await f.api("/usage?scope=mau&range=24h")).data.total).toMatchObject({ measured: true, durationMs: 1938000 });
  expect((await f.api("/usage?range=bad")).status).toBe(400);
  const { page, errors } = await browser(f);
  const requests: string[] = [];
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("request", req => { if (req.url().includes("/usage?")) requests.push(new URL(req.url()).search); });
  await page.emulateMedia({ colorScheme: "light" });
  await openChat(page, f, id);
  await page.locator(`[data-thread-row="${thread.id}"]`).click();
  const meter = page.locator(".mau-meter");
  await meter.hover();
  const readout = page.locator(".mau-readout");
  await see(readout.locator("div span:last-child")).toHaveText(["228K / 400K","3.83M","32m 18s","—"]);
  await meter.click();
  await page.mouse.move(0,0);
  await see(readout).toBeVisible();
  await page.keyboard.press("Escape");
  await page.evaluate(() => { location.hash = "#/settings/usage"; });
  const settings = page.locator(".mau-usage");
  await see(settings.locator(".u-bin")).toHaveCount(24);
  await see(settings.locator(".u-number")).toHaveText("4,309,040");
  await see(settings.locator(".u-facts svg")).toHaveCount(3);
  await see(settings.locator(".u-facts")).toContainText(/缓存命中.*运行耗时.*1 轮/);
  await see(settings).not.toContainText("等价 API");
  await settings.locator(".u-price").hover();
  await see(page.getByRole("tooltip")).toContainText(/等价 API 金额.*已计价 0\/1.*models\.dev/);
  await see(settings.locator(".u-partners h3")).toHaveText("按伙伴统计");
  await see(settings).toContainText("核对周报中的数据");
  await page.emulateMedia({ colorScheme: "dark" });
  await see(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await settings.getByText("7天",{exact:true}).click();
  await see(settings.locator(".u-bin")).toHaveCount(7);
  expect(requests).toEqual(["?range=24h&scope=all","?range=7d&scope=all"]);
  await settings.getByText("30天",{exact:true}).click();
  await see(settings.locator(".u-bin")).toHaveCount(30);
  await settings.getByText("明细",{exact:true}).click();
  await see(settings.locator("tbody tr")).toHaveCount(30);
  await settings.getByText("趋势",{exact:true}).click();
  await settings.locator(".df-trigger").click();
  await page.getByRole("button",{name:"上个月"}).click();
  await page.locator('[data-day="1"]').click();
  await page.locator('[data-day="1"]').click();
  await see(settings.locator(".u-bin")).toHaveCount(24);
  expect(requests.at(-1)).toMatch(/range=custom.*from=.*to=/);
  for (const query of ["range=custom","range=custom&from=2026-02-30&to=2026-03-02","range=7d&from=2026-01-01"])
    expect((await f.api("/usage?"+query)).status).toBe(400);
  expect(errors).toEqual([]);
}, 60000);

it.skipIf(!built)("keeps local usage out of team totals and combines billed models without empty tool rows", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await page.route("**/usage?**", async route => {
    const response = await route.fetch();
    const report = await response.json();
    if (route.request().url().includes("range=7d")) {
      await route.fulfill({ json: {
        ...report, local: true, granularity: undefined, buckets: report.buckets.map(({at}: {at:number})=>({at,input:15,observed:true,partial:false})), total: {
          ...report.team, known: { ...report.team.known, output: 1 }, measured: true,
        },
      } });
      return;
    }
    const row = (input: number) => ({
      ...report.team, input, measured: true, known: { input: 1, output: 1, cacheWrite: 1, cached: 1 },
      pricing: { amount: input / 100, priced: 1, catalog: 1, unpriced: 0, reported: 0 },
    });
    await route.fulfill({ json: {
      ...report, local: true, team: row(10), total: row(30),
      models: [{ ...row(10), provider: "openai", model: "openai/gpt-4.1" }],
      agents: [{ ...row(10), agentId: f.agent.id, name: "伙伴" }],
      tools: [
        { ...row(20), source: "claude-code", models: [{ ...row(20), provider: "proxy", model: "gpt-4.1" }] },
        { ...report.team, source: "codex-app", state: "not_found", models: [] },
      ],
    } });
  });
  await page.goto(f.base + "/#/settings/usage");
  const usage = page.locator(".mau-usage");
  const model = usage.locator(".u-model").filter({ hasText: "gpt-4.1" });
  await see(model).toContainText("$0.10");
  await see(usage).not.toContainText("Claude Code");
  await see(usage).not.toContainText("写 ");
  await see(usage).not.toContainText("已计价");
  await usage.getByText("仅 Mau 团队").click();
  await page.getByRole("option", { name: "全部本机工具" }).click();
  await see(usage).toContainText("Claude Code");
  await see(usage).not.toContainText("Codex App");
  await see(usage.locator(".u-facts")).toContainText("$0.30");
  await see(model).toHaveCount(1);
  await see(model.locator(".u-name")).toHaveText("gpt-4.1");
  await see(model).not.toContainText(/openai|proxy/);
  await see(model.locator(":scope > span")).toHaveText(["100.0%", "30", "$0.30"]);
  await see(model).toHaveAttribute("aria-label", /openai, proxy.*缓存读取 0.*缓存写入 0.*计价 2\/2/);
  await usage.getByText("全部本机工具").click();
  await page.getByRole("option", { name: "仅 Mau 团队" }).click();
  await see(usage).not.toContainText("Claude Code");
  await see(model).toContainText("$0.10");
  await usage.getByText("7天").click();
  await see(usage.locator(".u-column i")).toHaveCount(7);
  const tokens = usage.locator(".u-number").first();
  await see(tokens).toHaveText("—");
  await usage.getByText("仅 Mau 团队").click();
  await page.getByRole("option", { name: "全部本机工具" }).click();
  await see(tokens).toHaveText("0");
  expect(errors).toEqual([]);
}, 60000);

for (const engine of [chromium, webkit]) {
  it.skipIf(!built)(`groups avatars while preserving individual thread links and reply bubbles in ${engine.name()}`, async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
    const thread = await f.mau.partners.open("@alice:example.test", id, "整理验收记录", "check");
    const first = await f.turnOf(id);
    await first.call("partners", { recruit: { name: "编辑", duty: "核对材料" } });
    const send = (title: string) => first.call("partners", { message: { to: "编辑", title, text: title } });
    const one = await send("核对数据");
    const two = await send("核对来源");
    expect(two.session).toBeTruthy();
    expect(two.session).not.toEqual(one.session);
    end(first, "已经分开核对。");
    const { page, errors } = await browser(f, engine);
    // The second session has fallen out of the child's hot list and first history page.
    await page.route(`**/agents/${f.partner("编辑").id}/sessions`, route =>
      route.fulfill({ json: { data: [], active: [], earlier: null } }));
    await openChat(page, f, id);
    await page.locator(`[data-thread-row="${thread.id}"]`).click();
    const panel = page.locator(`[data-thread-page="${thread.id}"]`);
    const subtitle = panel.locator(".mau-thread-subtitle");
    await see(subtitle).toContainText("你发起");
    await see(subtitle).not.toContainText(/已派给|共.*轮/);
    const button = subtitle.getByRole("button", { name: "2 个子话题" });
    await see(button.locator(".mau-thread-avatars > *")).toHaveCount(1);
    const reply = panel.locator(".mau-run .room-chat-bubble", { hasText: "已经分开核对。" });
    await see(reply).toBeVisible();
    await see(reply).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await see(reply).not.toHaveCSS("padding-left", "0px");
    await button.press("Enter");
    const menu = page.getByRole("menu", { name: "2 个子话题" });
    await see(menu.getByRole("menuitem")).toHaveCount(2);
    await see(menu).toContainText("核对数据");
    await page.keyboard.press("Escape");
    await see(menu).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 812 });
    await button.click();
    await menu.getByRole("menuitem", { name: /核对来源/ }).click();
    const child = page.locator(`[data-thread-page="${two.session}"]`);
    await see(child.locator(".mau-chat-title strong")).toHaveText("核对来源");
    await child.getByRole("button", { name: "来自 helper" }).click();
    await see(button).toBeVisible();
    await see(menu).toHaveCount(0);
    expect(errors).toEqual([]);
  }, 45_000);
}

it.skipIf(!built)("keeps providers and pricing status in tooltips on single-line model rows", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  await page.route("**/usage?**", async route => {
    const report = await (await route.fetch()).json();
    const row = (model: string | null, amount: number | null) => ({
      ...report.team, model, provider: model && "google",
      pricing: { amount, priced: amount == null ? 0 : 1, unpriced: amount == null ? 1 : 0, catalog: 1, reported: 0 },
    });
    await route.fulfill({ json: { ...report, priceDate: Date.now(),
      team: { ...report.team, coverage: { ...report.team.coverage, missing: 2 },
        pricing: { amount: 1, priced: 1, unpriced: 2, catalog: 1, reported: 0 } },
      models: [row("gemini-4-neon-high", 1), row("no-rate", null), row(null, null)] } });
  });
  await page.goto(f.base + "/#/settings/usage");
  const usage = page.locator(".mau-usage");
  await see(usage.locator(".u-price")).toContainText("$1.00");
  await see(usage.locator(".u-price")).toHaveAttribute("aria-label", /已计价 1\/3.*2 轮缺少用量.*models\.dev/);
  const model = usage.locator(".u-model").filter({ hasText: "gemini-4-neon-high" });
  await see(model).toHaveAttribute("aria-label", /google/);
  await see(usage).not.toContainText("google");
  await see(usage.locator(".u-model").filter({ hasText: "no-rate" })).toHaveAttribute("aria-label", /未匹配公开定价/);
  await see(usage).toContainText("未记录模型");
  expect(errors).toEqual([]);
}, 45_000);

for (const engine of [chromium, webkit]) it.skipIf(!built)("anchors each historical redelivery of a peer result at its own row in " + engine.name(), async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, owner = "@alice:example.test";
  f.respond(async turn => {
    if (turn.agentId !== id) return "核对完成。\n\n" + "本周记录已逐项核对。\n\n".repeat(12);
    if (turn.delivered?.results) return "已收录";
    await turn.call("partners", { recruit: { name: "分析师", duty: "检查数据" } });
    await turn.call("partners", { message: { to: "分析师", text: "核对数据" } });
    return "已交给分析师";
  });
  const thread = await f.mau.partners.open(owner, id, "检查报告", "redelivery");
  await f.until(() => f.messages()[0]?.status === "returned", "returned");
  const ledger = f.service.hubs.hub(owner).resolve("obs:" + id + ":" + thread.id).ledger;
  const result = (await f.thread(id, thread.id)).find(e => e.kind === "message" && e.display?.partnerResults)!;
  const body = ledger.event(result.eventId)!.body;
  // An older installation could record the same result in four distinct delivery events.
  for (let i = 1; i < 4; i++) ledger.append(thread.id, {
    kind: "message", role: "user", senderType: "agent", senderId: result.sender.id, body,
  });
  const { page, errors } = await browser(f, engine);
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.setViewportSize({ width: 1280, height: 640 });
  await openChat(page, f, id);
  await page.locator(`[data-thread-row="${thread.id}"]`).click();
  const stream = page.locator(`[data-thread-page="${thread.id}"] .room-message-stream`);
  const peers = stream.locator('article[data-room-message-id^="peer:"]');
  await see(peers).toHaveCount(4);
  await see(peers.last()).toContainText("核对完成");
  const ids = await stream.locator("[data-room-message-id]").evaluateAll(nodes => nodes.map(n => n.getAttribute("data-room-message-id")));
  expect(new Set(ids).size).toBe(ids.length);
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await see(page.locator("html")).toHaveAttribute("data-theme", theme);
    // Also exercise the scroll guard independently by injecting an ambiguous anchor into the DOM.
    const positions = await peers.evaluateAll(async (nodes, duplicate) => {
      const stream = nodes[0]!.closest<HTMLElement>(".room-message-stream")!;
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const second = nodes[1]!, original = second.getAttribute("data-room-message-id")!;
      if (duplicate) second.setAttribute("data-room-message-id", nodes[0]!.getAttribute("data-room-message-id")!);
      stream.scrollTop = 0;
      await frame(); await frame();
      stream.scrollTop += second.getBoundingClientRect().top - stream.getBoundingClientRect().top - 40;
      await frame(); await frame();
      const top = stream.scrollTop;
      stream.scrollTop += 15;
      await frame(); await frame();
      const delta = stream.scrollTop - top;
      second.setAttribute("data-room-message-id", original);
      return { top, delta };
    }, theme === "dark");
    expect(positions.top).toBeGreaterThan(100);
    expect(positions.delta).toBeCloseTo(15, 0);
  }
  expect(errors).toEqual([]);
}, 60_000);
