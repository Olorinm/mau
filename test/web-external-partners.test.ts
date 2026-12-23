import { afterEach, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, expect as see, type Page } from "@playwright/test";
import { linkComputer } from "./fixtures/host-links.js";
import { partnersFixture, type PartnersFixture } from "./fixtures/partners.js";

// Browser acceptance, in the built console, of a partner that is an agent on the owner's computer: creating it,
// its pairing code, its device in place of an environment, and what its profile leaves out.
const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function browser(f: PartnersFixture) {
  const instance = await chromium.launch({ headless: true });
  cleanup.push(() => instance.close());
  const context = await instance.newContext({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1200, height: 900 }, extraHTTPHeaders: f.edgeHeaders() });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors };
}
const chip = (page: Page, agentId: string) => page.locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
const profile = (page: Page) => page.getByRole("complementary", { name: "伙伴资料" });
const tabs = (page: Page) => profile(page).getByRole("group", { name: "伙伴资料分类" }).getByRole("button");
const tab = (page: Page, name: string) => profile(page).getByRole("group", { name: "伙伴资料分类" }).getByRole("button", { name, exact: true });
const roster = (page: Page) => page.getByRole("complementary", { name: "全部对话" });

it.skipIf(!built)("creates a partner on the owner's computer, shows its pairing code once, then its device in place of an environment", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), links = f.mau.router.hostLinks;
  const { page, errors } = await browser(f);
  const posted: unknown[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().endsWith("/_mau/v1/agents")) posted.push(request.postDataJSON()); });
  await page.goto(f.base + "?agent=" + encodeURIComponent(f.agent.id));
  await see(chip(page, f.agent.id)).toHaveAttribute("aria-current", "true");
  if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
  await roster(page).getByRole("button", { name: "新建", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建伙伴" });
  await dialog.getByLabel("名称").fill("🎨".repeat(49));
  await see(dialog.getByLabel("名称")).toHaveAttribute("aria-invalid", "true");
  await dialog.getByLabel("名称").fill("前端 1_💻");
  await dialog.getByLabel("职责").fill("在我的笔记本上整理文件");
  // The third kind has nothing more to choose: no profile, no partner to share with.
  await dialog.getByRole("group", { name: "环境类型" }).getByRole("button", { name: "我的电脑", exact: true }).click();
  await see(dialog.getByRole("group", { name: "环境类型" }).getByRole("button", { name: "我的电脑", exact: true })).toHaveAttribute("aria-pressed", "true");
  await see(dialog.locator(".partner-dialog-kernel-option")).toHaveCount(0);
  await see(dialog.getByRole("combobox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "创建" }).click();
  // The code and the command are shown once, with the partner already made.
  const pairing = page.getByRole("dialog", { name: "前端 1_💻" });
  await see(pairing.locator(".mau-pairing-code-value")).toHaveText(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  const first = await pairing.locator(".mau-pairing-code-value").innerText();
  await see(pairing.locator(".mau-pairing-command")).toHaveText(`agent-host link --config host.json --url http://127.0.0.1 --code ${first}`);
  await see(pairing.locator(".agent-status-line")).toHaveText("等待配对");
  expect(posted).toEqual([{ name: "前端 1_💻", kind: "external", duty: "在我的笔记本上整理文件" }]);
  await pairing.getByRole("button", { name: "完成" }).click();
  const laptop = f.partner("前端 1_💻");
  await see(chip(page, laptop.id)).toHaveAttribute("aria-current", "true");
  await page.getByPlaceholder("发送消息…").fill("/");
  const commands = page.getByRole("listbox", { name: "斜杠命令" });
  await see(commands).toBeVisible();
  await see(commands.getByRole("option", { name: /\/thread/ })).toHaveCount(0);
  // A message written before a computer is paired waits, and the conversation says for what.
  await page.getByRole("textbox").last().fill("在吗？");
  await page.keyboard.press("Enter");
  const stream = page.locator(".room-chat-stream");
  await see(stream.locator(".room-chat-thinking")).toHaveText("等待配对");

  // Its profile: a device where the others have an environment, and neither capabilities nor documents.
  await page.locator(`button.mau-chat-title[data-chat-key="agent:${laptop.id}"]`).click();
  const card = profile(page), row = (title: string) => card.locator(".agent-list-row").filter({ has: page.locator(".agent-list-row-title", { hasText: new RegExp(`^${title}$`) }) });
  await see(card.getByRole("heading", { name: "前端 1_💻" })).toBeVisible();
  await see(tabs(page)).toHaveCount(3);
  for (const name of ["状态", "消息渠道", "配置"]) await see(tab(page, name)).toBeVisible();
  for (const name of ["能力", "文档"]) await see(tab(page, name)).toHaveCount(0);
  await see(card.getByRole("heading", { name: "设备" })).toBeVisible();
  await see(card.getByRole("heading", { name: "运行环境" })).toHaveCount(0);
  await see(row("状态")).toContainText("等待配对");
  await see(row("配置环境 · Cloud")).toHaveCount(0);
  await see(row("解除配对")).toHaveCount(0);
  // A new code from the profile; the computer that uses it becomes the device.
  await row("生成配对码").click();
  await see(card.locator(".mau-pairing-code-value")).not.toHaveText(first);
  const computer = await linkComputer(f.base, await card.locator(".mau-pairing-code-value").innerText(), cleanup, { name: "work-laptop", platform: "win32" });
  await see(row("状态")).toContainText("在线");
  await see(row("设备名")).toContainText("work-laptop");
  await see(row("平台")).toContainText("win32");
  await see(row("内核")).toContainText("claude");
  await see(row("最近在线")).toBeVisible();
  await see(card.locator(".mau-pairing-code-value")).toHaveCount(0);
  await see(row("重新配对")).toBeVisible();
  // The list says online or offline, never an environment state.
  computer.disconnect();
  await see(row("状态")).toContainText("离线", { timeout: 15_000 });

  // Configuration: its kernel, and neither a model nor an environment to destroy.
  await tab(page, "配置").click();
  await see(row("内核")).toContainText("claude");
  await see(row("模型")).toHaveCount(0);
  await see(row("方案")).toHaveCount(0);
  await see(row("销毁环境")).toHaveCount(0);
  await see(row("解散伙伴")).toBeVisible();
  await see(row("删除伙伴")).toBeVisible();
  await row("编辑名称和描述").click();
  await card.getByLabel("名称", { exact: true }).fill("bad/name");
  await see(card.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await card.getByLabel("名称").fill("我的 Mac 🧑🏽‍💻");
  await card.getByLabel("描述", { exact: true }).fill("My workstation");
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await see(card.getByRole("heading", { name: "我的 Mac 🧑🏽‍💻", exact: true })).toBeVisible();
  await see(card.getByText("My workstation", { exact: true })).toBeVisible();
  // Unpairing asks first, then leaves the partner waiting for a computer.
  await tab(page, "状态").click();
  await row("解除配对").click();
  await page.getByRole("dialog", { name: "解除 我的 Mac 🧑🏽‍💻 的配对？" }).getByRole("button", { name: "解除配对", exact: true }).click();
  await see(row("状态")).toContainText("等待配对");
  expect(links.get(laptop.id)).toBeUndefined();
  // The conversation's header says waiting, online or offline, never an environment state.
  await card.getByRole("button", { name: "全部对话" }).click();
  const state = page.locator(".mau-chat-title small");
  await see(state).toHaveText("等待配对");
  const again = await linkComputer(f.base, (await f.api(`/agents/${laptop.id}/device/pair`, {})).data.code, cleanup);
  await see(state).toHaveText("在线", { timeout: 15_000 });
  again.disconnect();
  await see(state).toHaveText("离线", { timeout: 15_000 });
  await see(chip(page, laptop.id).locator(".agent-pixel-avatar")).toHaveAttribute("data-state", "offline");
  expect(errors).toEqual([]);
}, 90_000);

it.skipIf(!built)("opens a linked partner topic using the same /thread composer and reuses it on reply", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const created = await f.api("/agents", { name: "linked", kind: "external" }), id = created.data.agent.id;
  const computer = await linkComputer(f.base, created.data.pairing.code, cleanup, { partnerSessions: true });
  computer.respond(turn => "回复 " + turn.body.input);
  await f.until(async () => (await f.api("/agents/" + id)).data.partnerSessions, "link reports session support");
  const { page, errors } = await browser(f);
  await page.goto(f.base + "?agent=" + encodeURIComponent(id));
  await see(chip(page, id)).toHaveAttribute("aria-current", "true");
  const main = page.getByRole("textbox", { name: "发送消息…" });
  await main.fill("/");
  await page.getByRole("option", { name: /\/thread/ }).click();
  await main.press("Enter");
  const input = page.locator('[data-thread-page="draft"] textarea');
  await input.fill("话题一");
  await input.press("Enter");
  const thread = page.locator('[data-thread-page^="ps-"]');
  await see(thread.locator("article.from-agent").last()).toContainText("回复 话题一");
  await thread.locator("textarea").fill("继续一");
  await thread.locator("textarea").press("Enter");
  await see(thread.locator("article.from-agent").last()).toContainText("回复 继续一");
  expect(computer.turns).toHaveLength(2);
  expect(computer.turns[1]!.body.sessionId).toBe(computer.turns[0]!.body.sessionId);
  expect(errors).toEqual([]);
}, 35000);

it.skipIf(!built).each([false, true])("changes external file transfers from the profile, guarded=%s", async guarded => {
  const guardConfig = guarded ? { outboundGuards: [{ match: { external: true }, timeoutMs: 2000, command: [process.execPath, "-e", "process.exit(1)"] }] } : undefined;
  const f = await partnersFixture(cleanup, { webRoot, guardConfig });
  const created = await f.api("/agents", { name: guarded ? "顾问 C" : "Claude", kind: "external",
    duty: guarded ? "分析方案，提供独立建议" : "协助整理文档和代码" });
  const id = created.data.agent.id;
  await linkComputer(f.base, created.data.pairing.code, cleanup);
  await f.until(async () => (await f.api("/agents/" + id)).data.connection === "online", "connected");
  const { page, errors } = await browser(f);
  const card = profile(page);
  const config = async (agent: string) => {
    await page.goto(f.base + "?agent=" + agent);
    await page.locator('button.mau-chat-title[data-chat-key="agent:' + agent + '"]').click();
    await tab(page, "配置").click();
  };
  const section = card.getByRole("heading", { name: "文件收发" });
  await config(f.agent.id);
  await see(section).toHaveCount(0);
  await config(id);
  await see(section).toBeVisible();
  const receive = card.getByRole("combobox", { name: "接收文件" });
  const send = card.getByRole("combobox", { name: "发送文件" });
  const status = card.getByText(guarded ? "已启用脱敏检查（外发文本自动扫描）" : "未启用脱敏检查", { exact: true });
  await see(status).toBeVisible();
  await see(receive).toHaveText("关闭");
  await see(send).toHaveText("关闭");
  await receive.click();
  await page.getByRole("option", { name: "开启" }).click();
  await see(receive).toHaveText("开启");
  const select = async (choice: string) => {
    await send.click();
    await page.getByRole("option", { name: new RegExp(choice) }).click();
  };
  await select("仅文本文件");
  await see(send).toHaveText("仅文本文件");
  if (guarded) {
    await select("文本与媒体");
    const dialog = page.getByRole("dialog", { name: "允许发送这些文件？" });
    await see(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await see(send).toHaveText("仅文本文件");
    expect((await f.api("/agents/" + id + "/files")).data.binary).toEqual([]);
    await select("文本与图片");
    await dialog.getByRole("button", { name: "允许发送", exact: true }).click();
    await see(send).toHaveText("文本与图片");
    await select("仅文本文件");
  } else {
    await select("文本与媒体");
  }
  const label = guarded ? "仅文本文件" : "文本与媒体";
  await see(send).toHaveText(label);
  await config(id);
  await see(status).toBeVisible();
  await see(send).toHaveText(label);
  await see(receive).toHaveText("开启");
  if (process.env.FILE_SETTINGS_SHOTS) {
    const path = process.env.FILE_SETTINGS_SHOTS + (guarded ? "/guarded" : "/unguarded");
    await page.screenshot({ path: path + ".png", animations: "disabled" });
    await card.screenshot({ path: path + "-profile.png", animations: "disabled" });
  }
  await select("关闭");
  await see(send).toHaveText("关闭");
  expect((await f.api("/agents/" + id + "/files")).data).toEqual({ guarded, send: false, receive: true, binary: [] });
  expect(errors).toEqual([]);
}, 60000);
