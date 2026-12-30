import { see, session, engine } from "./session.js";
import { afterEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Locator, type Page } from "@playwright/test";
import { partnersFixture, type PartnersFixture } from "../fixtures/partners.js";
import { partnerConversations } from "../fixtures/partner-console.js";

// Browser acceptance of a partner's sessions as threads of its page, in the built console: where a piece of work
// stands, what opens beside the conversation, and writing in it.
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function browser(f: PartnersFixture) {
  const instance = session(cleanup);
  const context = await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1280, height: 900 }, extraHTTPHeaders: f.edgeHeaders() });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors };
}
const chip = (page: Page, agentId: string) => page.locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
const openChat = async (page: Page, f: PartnersFixture, agentId: string) => {
  await page.goto(f.base + "?agent=" + encodeURIComponent(agentId));
  await see(chip(page, agentId)).toHaveAttribute("aria-current", "true");
};

it("keeps editing focus inside the control on " + engine.name(), async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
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
});

// Mount the tall owner message before emitting a delta. Otherwise the first scroll gesture
// can coincide with the initial transcript, fonts and disclosure taking their final heights.
async function streamingChat(f: PartnersFixture, id: string) {
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  const stream = page.locator(".room-message-stream");
  const previous = stream.locator(".from-user .room-chat-bubble");
  const reply = stream.locator(".from-agent .room-chat-bubble");
  const gap = () => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  const atEnd = async () => {
    await stream.evaluate(async el => {
      await document.fonts.ready;
      await Promise.all([...el.querySelectorAll(".room-chat-message")].flatMap(row =>
        row.getAnimations().map(animation => animation.finished.catch(() => undefined))));
      await new Promise(requestAnimationFrame);
    });
    await expect.poll(gap).toBe(0);
  };
  await see(previous).toBeVisible();
  await expect.poll(() => stream.evaluate(el => el.scrollTop)).toBeGreaterThan(100);
  await atEnd();
  return { page, errors, stream, previous, reply, gap, atEnd };
}

for (const text of ["开始核对。", "多行正文，核对字幕和画面中的品名与价格。".repeat(10)]) {
  it("keeps streamed text visible through a tool step (" + text.length + ") on " + engine.name(), async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
    await f.say(id, "核对字幕和画面。\n".repeat(40));
    const turn = await f.turnOf(id), runId = turn.runId, { events } = f.runs.get(runId)!;
    const tool = (callId: string) => ({ runId, type: "tool.started", callId, tool: "search", input: {} });
    const { errors, stream, previous, reply, atEnd } = await streamingChat(f, id);
    const toggle = stream.locator(".og-disclosure--room-run > .og-disclosure-row > .og-disclosure-toggle");
    const top = () => previous.evaluate(el => el.getBoundingClientRect().top);
    events.push(tool("first"), { runId, type: "assistant.delta", itemId: "report", text });
    await see(reply).toHaveText(text);
    await see(toggle).toBeVisible();
    await atEnd();
    const before = await top();
    events.push(tool("second"));
    await see(toggle).toContainText("+1");
    await see(reply).toHaveText(text);
    await expect.poll(top).toBeCloseTo(before, 0);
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
  });
}

it("respects small scrolls and follows composer and dock resizes at the end on " + engine.name(), async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  await f.say(id, "核对字幕和画面。\n".repeat(40));
  const turn = await f.turnOf(id);
  const { page, errors, stream, reply, gap, atEnd } = await streamingChat(f, id);
  f.runs.get(turn.runId)!.events.push({ runId: turn.runId, type: "assistant.delta", text: "开始核对。" });
  await see(reply).toHaveText("开始核对。");
  await atEnd();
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
});

it("leaves rubber banding alone and resumes following after growth on " + engine.name(), async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  await f.say(id, "查看画面。\n".repeat(40));
  const turn = await f.turnOf(id);
  const { errors, stream, reply, atEnd } = await streamingChat(f, id);
  f.runs.get(turn.runId)!.events.push({ runId: turn.runId, type: "assistant.delta", text: "开始核对。" });
  await see(reply).toHaveText("开始核对。");
  await atEnd();
  const result = await stream.evaluate(async el => {
    const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    // The real opening scroll must finish before we drive a synthetic overscroll and scrollend.
    await settle();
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
});

it("keeps message actions anchored while visible on " + engine.name(), async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
  for (const reply of ["已核对。", "请核对清单中的字幕、封面和画幅。".repeat(8)]) {
    f.respond(() => reply);
    await f.say(id, "确认结果");
    await f.until(async () => (await f.answers(id)).includes(reply), "completed reply");
  }
  const { page, errors } = await browser(f);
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
});

it("labels a forwarded correction once in the thread and leaves the main message intact", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id, end = f.hold();
  await f.say(id, "比较两个方案");
  const main = await f.turnOf(id);
  const { session } = await main.call("threads", { open: { title: "方案成本" } });
  end(main, "已开始");
  const job = await f.turnOf(id, 1);
  await f.say(id, "把维护成本也算进去");
  const correction = await f.turnOf(id, 2);
  expect(await correction.call("threads", { steer: session })).toMatchObject({ status: "steered" });
  end(correction); end(job);
  const { page, errors } = await browser(f);
  await openChat(page, f, id);
  await see(page.getByText("把维护成本也算进去", { exact: true })).toBeVisible();
  await page.locator(`[data-thread-row="${session}"]`).click();
  const panel = page.locator(`[data-thread-page="${session}"]`);
  await see(panel.getByText("来自主对话，用户说：“把维护成本也算进去”", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

it("opens the pressed thread once even when a new thread shifts the roster or conversation", async () => {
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
});

it(
  `switches on the first click after sending while the receipt is pending (${engine.name()})`, async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(async () => "已完成");
    await f.say(id, "主对话");
    await f.turnOf(id);
    const thread = await f.mau.partners.open("@alice:example.test", id, "另一条话题", "target");
    await f.turnOf(id, 1);
    const { page, errors } = await browser(f);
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
  });

it(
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
    const { page, errors } = await browser(f);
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
  });

it("opens a focused draft with /thread and creates a thread only after the first message", async () => {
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
});

it("resumes a long running thread without painting a partial backlog or rewinding its cursor", async () => {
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
});
