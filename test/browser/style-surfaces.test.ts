import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { mauFixture } from "../fixtures/mau.js";
import { see, session } from "./session.js";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function open(width: number, theme: "light" | "dark" = "light") {
  const f = await mauFixture(cleanup, { webRoot }, {});
  await f.api(f.path, { profileId: "cloud" });
  expect((await f.settled()).state).toBe("ready");
  const page = await session(cleanup).newPage({ locale: "zh-CN", viewport: { width, height: 900 },
    hasTouch: width === 390, reducedMotion: "reduce", colorScheme: theme, extraHTTPHeaders: f.edgeHeaders() });
  await page.addInitScript(mode => {
    localStorage.setItem("mau.theme", mode);
    if (innerWidth === 390) localStorage.setItem("mau.rosterCollapsed", "1");
  }, theme);
  await page.goto(f.base);
  const row = page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`);
  await row.click();
  const composer = page.getByPlaceholder("发送消息…");
  await see(composer).toBeInViewport();
  return { page, row, composer, profile: page.getByRole("complementary", { name: "伙伴资料" }) };
}

it("keeps a desktop draft while opening the partner profile beside the conversation", async () => {
  const { page, composer, profile } = await open(1440);
  await composer.fill("未发送的草稿");
  await page.locator("button.mau-chat-title").click();
  await see(profile).toBeInViewport();
  await see(composer).toBeInViewport();
  await profile.getByRole("button", { name: "全部对话" }).click();
  await see(composer).toHaveValue("未发送的草稿");
});

it("returns from a mobile profile through the chat to the roster and restores its draft", async () => {
  const { page, composer, profile, row } = await open(390);
  await composer.fill("手机草稿");
  await page.locator("button.mau-chat-title").tap();
  await see(profile).toBeInViewport();
  await see(composer).toBeHidden();
  await profile.getByRole("button", { name: "全部对话" }).tap();
  await see(composer).toHaveValue("手机草稿");
  await page.getByRole("button", { name: "返回", exact: true }).tap();
  await see(page.getByRole("navigation", { name: "主导航" })).toBeInViewport();
  await row.tap();
  await see(composer).toHaveValue("手机草稿");
});

it("keeps the dark-mode command picker on screen and restores keyboard focus", async () => {
  const { page, composer } = await open(900, "dark");
  await composer.fill("/");
  const menu = page.getByRole("listbox", { name: "斜杠命令" });
  await see(menu).toBeInViewport({ ratio: 1 });
  await see(composer).toBeFocused();
  await composer.press("Escape");
  await see(menu).toBeHidden();
  await see(composer).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
