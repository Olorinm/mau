import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, expect as see, type Page, type Locator } from "@playwright/test";
import { mauFixture } from "./fixtures/mau.js";

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const built = existsSync(webRoot + "index.html");
if (!built && process.env.MAU_WEB_E2E === "1") throw new Error("web_console_build_required");
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function capture(page: Page, id: string) {
  const dir = process.env.MAU_STYLE_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${dir}/${id}.png`, animations: "disabled", caret: "hide" });
  const data = await page.evaluate(() => [...document.querySelectorAll("body, body *")]
    .filter(el => !["SCRIPT", "STYLE", "LINK"].includes(el.tagName))
    .map(el => {
      const cs = getComputedStyle(el), r = el.getBoundingClientRect();
      return { tag: el.tagName, classes: el.className, box: [r.x, r.y, r.width, r.height],
        background: cs.backgroundColor, color: cs.color, font: cs.fontSize, radius: cs.borderRadius };
    }));
  writeFileSync(`${dir}/${id}.json`, JSON.stringify(data));
}
async function pageSurface(dialog: Locator, dark: boolean) {
  const values = await dialog.evaluate(el => {
    const rgb = document.createElement("canvas").getContext("2d")!;
    const sample = (color: string) => {
      rgb.clearRect(0, 0, 1, 1);
      rgb.fillStyle = color; rgb.fillRect(0, 0, 1, 1);
      return [...rgb.getImageData(0, 0, 1, 1).data];
    };
    const selection = getComputedStyle(el.querySelector("h2") ?? el, "::selection");
    return { background: sample(getComputedStyle(el).backgroundColor), highlight: sample(selection.backgroundColor), ink: sample(selection.color) };
  });
  expect(values.background[3]).toBe(255);
  const brightness = Math.max(...values.background.slice(0, 3));
  if (dark) expect(brightness).toBeLessThan(90); else expect(brightness).toBeGreaterThan(230);
  if (!dark) return;
  // A selected passage stands out from the dark panel, and its letters remain legible on the highlight.
  const luminance = (rgba: number[]) => rgba.slice(0, 3).reduce((sum, byte, index) => {
    const channel = byte / 255;
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);
  const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const highlight = luminance(values.highlight);
  expect(contrast(highlight, luminance(values.background))).toBeGreaterThanOrEqual(3);
  expect(contrast(highlight, luminance(values.ink))).toBeGreaterThanOrEqual(4.5);
  // A dark dialog has the page colour: the scrim behind it has to dim the page clearly.
  const scrims = await dialog.page().evaluate(() => [...document.querySelectorAll(".modal-overlay, .agent-modal-overlay")].map(el => {
    const rgb = document.createElement("canvas").getContext("2d")!;
    rgb.fillStyle = getComputedStyle(el).backgroundColor; rgb.fillRect(0, 0, 1, 1);
    return rgb.getImageData(0, 0, 1, 1).data[3] / 255;
  }));
  expect(scrims.length).toBeGreaterThan(0);
  for (const alpha of scrims) expect(alpha).toBeGreaterThanOrEqual(0.5);
}

for (const mode of ["light", "dark", "system"] as const) for (const width of [390, 900, 1440]) {
  it.skipIf(!built)(`keeps console dialogs readable and interactive: ${mode} at ${width}`, async () => {
    const f = await mauFixture(cleanup, { webRoot }, {});
    await f.api(f.path, { profileId: "cloud" }); expect((await f.settled()).state).toBe("ready");
    const instance = await chromium.launch({ headless: true }); cleanup.push(() => instance.close());
    const context = await instance.newContext({ hasTouch: width === 390, viewport: { width, height: 900 }, locale: "zh-CN", reducedMotion: "reduce",
      colorScheme: mode === "light" ? "light" : "dark", extraHTTPHeaders: f.edgeHeaders() });
    await context.addInitScript(theme => {
      localStorage.setItem("mau.theme", theme);
      if (innerWidth === 390) localStorage.setItem("mau.rosterCollapsed", "1");
    }, mode);
    const page = await context.newPage(); page.setDefaultTimeout(8000);
    const errors: string[] = []; page.on("pageerror", e => errors.push(e.message));
    await page.route("**/_mau/v1/connector-accounts**", route => route.fulfill({ json: { configured: true, data: [
      { id: "work-gmail", kind: "google", label: "Gmail", state: "authorization_required", verification: "none", scopes: [], assignedAgents: [f.agent.id], permission: "read-only" },
    ] } }));
    await page.goto(f.base);
    await page.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
    const composer = page.getByPlaceholder("发送消息…"); await see(composer).toBeVisible();
    const prefix = `${mode}-${width}`;
    await capture(page, `${prefix}-chat`);
    if (width === 1440) {
      // One capsule down the left edge, the mark at its head and the destinations under it; the page beside them.
      const box = (selector: string) => page.evaluate(q => { const r = document.querySelector(q)!.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }, selector);
      const [mark, bar, list, card] = [await box(".app-mark"), await box(".app-switch"), await box(".mau-roster"), await box(".room-main-panel")];
      expect(mark[0]!).toBeLessThan(40); expect(bar[0]!).toBeLessThan(40); expect(mark[1]!).toBeGreaterThan(bar[1]!); expect(mark[3]!).toBeLessThan(bar[3]!); expect(bar[2]!).toBeLessThan(list[0]!);
      // The list is beside the conversation, never over it.
      expect(list[2]!).toBeLessThanOrEqual(card[0]!); expect(list[1]!).toBe(card[1]!);
      const roster = page.locator(".mau-roster"); await see(roster).toBeVisible();
      await capture(page, `${prefix}-roster`);
      const selectedRow = roster.locator('.mau-roster-row[aria-current="true"]');
      const info = roster.getByRole("button", { name: "伙伴资料 · helper" });
      const meta = selectedRow.locator(".mau-roster-meta");
      await composer.hover();
      await see(info).toHaveCSS("opacity", "0");
      await see(info).toHaveCSS("pointer-events", "none");
      await see(meta).toHaveCSS("visibility", "visible");
      await selectedRow.hover();
      await see(info).toHaveCSS("opacity", "1");
      await see(meta).toHaveCSS("visibility", "hidden");
      const icon = (await info.locator("svg").boundingBox())!, target = (await info.boundingBox())!, row = (await selectedRow.boundingBox())!;
      expect(icon.x + icon.width / 2).toBeCloseTo(target.x + target.width / 2, 0);
      expect(icon.y + icon.height / 2).toBeCloseTo(row.y + row.height / 2, 0);
      await composer.hover();
      await see(info).toHaveCSS("opacity", "0");
      await selectedRow.focus();
      await page.keyboard.press("Tab");
      await see(info).toBeFocused();
      await see(info).toHaveCSS("opacity", "1");
      await page.keyboard.press("Enter");
      const details = page.getByRole("complementary", { name: "伙伴资料" });
      await details.getByRole("button", { name: "全部对话" }).click();
      const seam = page.getByRole("separator", { name: "调整会话列表宽度" });
      const bounds = (await seam.boundingBox())!;
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x - 180, y);
      await see(roster).toHaveCSS("width", "160px");
      await see(seam.locator(".mau-roster-width-badge")).toHaveText("松手成头像条");
      // Release at a newer coordinate before the queued preview frame can run.
      await seam.evaluate((el, { x, y }) => {
        for (const [type, clientX] of [["pointermove", x - 190], ["pointerup", x + 20]] as const) {
          el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY: y }));
        }
      }, { x, y });
      await page.mouse.up();
      await see(roster).toHaveCSS("width", "360px");
      await seam.dblclick();
      await see(roster).toHaveCSS("width", "340px");
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 180, y); await page.mouse.up();
      await see(roster).toHaveAttribute("data-mode", "strip");
      const currentAvatar = roster.locator('.mau-roster-row[aria-current="true"]');
      await currentAvatar.hover();
      await see(roster.getByRole("button", { name: /^伙伴资料 · / })).toHaveCount(0);
      await composer.fill("未发送的草稿");
      await currentAvatar.click();
      await see(currentAvatar).toBeVisible();
      await see(composer).toHaveValue("未发送的草稿");
      await page.locator("button.mau-chat-title").click();
      const partnerProfile = page.getByRole("complementary", { name: "伙伴资料" });
      await see(partnerProfile).toBeVisible();
      await partnerProfile.getByRole("button", { name: "全部对话" }).click();
      await see(roster).toHaveAttribute("data-mode", "strip");
      const stripBounds = (await seam.boundingBox())!;
      const sx = stripBounds.x + stripBounds.width / 2, sy = stripBounds.y + stripBounds.height / 2;
      await page.mouse.move(sx, sy); await page.mouse.down(); await page.mouse.move(0, sy); await page.mouse.up();
      await see(roster).toBeHidden();
      await page.locator("button.mau-chat-title").click();
      await see(roster).toBeVisible();
      // A partner's profile stands in place of the list and leaves the conversation where it is; back returns to the list.
      await page.locator("button.mau-chat-title").click();
      const profile = page.getByRole("complementary", { name: "伙伴资料" }); await see(profile).toBeVisible();
      expect(await box(".mau-roster")).toEqual(list);
      const profileCard = await box(".room-main-panel");
      expect(profileCard[0]!).toBeGreaterThanOrEqual(list[2]!); expect(profileCard.slice(1)).toEqual(card.slice(1));
      await capture(page, `${prefix}-profile`);
      await profile.getByRole("button", { name: "全部对话" }).click();
      await see(page.getByRole("complementary", { name: "全部对话" })).toBeVisible(); await see(composer).toBeVisible();
    }
    if (width === 390) {
      // A phone shows one page at a time. In a conversation the destinations are put away and the name opens the profile.
      const dock = page.getByRole("navigation", { name: "主导航" }), roster = page.locator(".mau-roster");
      await see(dock).toBeHidden(); await see(roster).toBeHidden();
      await see(page.getByRole("separator", { name: "调整会话列表宽度" })).toHaveCount(0);
      await page.locator("button.mau-chat-title").click();
      const profile = page.getByRole("complementary", { name: "伙伴资料" }); await see(profile).toBeVisible(); await see(composer).toBeHidden();
      expect(await profile.evaluate(el => el.getBoundingClientRect().width)).toBe(390);
      const tabs = profile.locator(".mau-profile-tabs");
      const strip = (await tabs.boundingBox())!;
      for (const tab of await tabs.getByRole("button").all()) {
        const rect = (await tab.boundingBox())!;
        expect(rect.height).toBeLessThan(strip.height);
        expect(rect.y + rect.height / 2).toBeCloseTo(strip.y + strip.height / 2, 1);
      }
      await capture(page, `${prefix}-profile`);
      // Back from the profile is the conversation; back from the conversation is the list, with the destinations at its foot.
      await profile.getByRole("button", { name: "全部对话" }).click(); await see(composer).toBeVisible();
      await page.getByRole("button", { name: "返回", exact: true }).click();
      await see(roster).toBeVisible(); await see(dock).toBeVisible(); await capture(page, `${prefix}-roster`);
      await see(dock.getByRole("button")).toHaveText(["对话", "定时任务"]);
      await roster.locator(`.mau-roster-row[data-chat-key="agent:${f.agent.id}"]`).click();
      await see(roster).toBeHidden(); await see(composer).toBeVisible();
    }
    await composer.fill("/"); await see(page.getByRole("listbox", { name: "斜杠命令" })).toBeVisible();
    await see(composer).toBeFocused();
    for (const part of [composer, page.locator(".room-composer .opengrove-composer")]) {
      await see(part).toHaveCSS("outline-style", "none");
      await see(part).toHaveCSS("box-shadow", "none");
    }
    await capture(page, `${prefix}-commands`);
    await composer.fill("/clear"); await page.getByRole("option", { name: /\/clear/ }).click();
    await see(page.locator(".rooms-command-prefix")).toHaveText("clear");
    await page.locator(".opengrove-send").click();
    const clear = page.getByRole("dialog", { name: "清空聊天记录？" }); await see(clear).toBeVisible();
    await capture(page, `${prefix}-confirm`); await pageSurface(clear, mode !== "light");
    await page.keyboard.press("Tab"); expect(await clear.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await clear.getByRole("button", { name: "取消", exact: true }).click();
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    const settings = page.getByRole("dialog", { name: "设置" }); await see(settings).toBeVisible();
    await see(settings.getByRole("heading", { name: "通用", exact: true })).toBeVisible();
    if (width === 390) {
      const back = (await settings.locator(".agent-settings-page-header .agent-circle-button").boundingBox())!;
      const close = (await settings.locator(".agent-settings-close").boundingBox())!;
      expect(close.height).toBe(32);
      expect(close.y + close.height / 2).toBeCloseTo(back.y + back.height / 2, 1);
    }
    await capture(page, `${prefix}-settings`); await pageSurface(settings, mode !== "light");
    await see(settings.getByRole("combobox", { name: "消息宽度" })).toBeVisible();
    // An extra grid row can shrink both panes while the outer dialog stays the same size.
    const panes = () => settings.locator(".agent-settings-nav, .agent-settings-main").evaluateAll(els =>
      els.map(el => ({ box: el.getBoundingClientRect().toJSON(), scrollHeight: el.scrollHeight, scrollTop: el.scrollTop })));
    const beforeMenu = await panes();
    expect(beforeMenu).toHaveLength(width === 390 ? 1 : 2);
    const language = settings.getByRole("combobox", { name: "语言" }); await language.click();
    const popup = settings.getByRole("listbox");
    await see(popup).toBeVisible();
    await page.keyboard.press("ArrowDown");
    expect(await panes()).toEqual(beforeMenu);
    for (const target of [settings, popup, popup.locator("[data-highlighted]").first()]) {
      await see(target).toHaveCSS("outline-style", "none");
    }
    await capture(page, `${prefix}-language-menu`);
    await page.keyboard.press("Escape");
    await see(popup).toBeHidden();
    await see(language).toBeFocused();
    expect(await panes()).toEqual(beforeMenu);
    await capture(page, `${prefix}-keyboard-focus`);
    await page.evaluate(() => { location.hash = "#/settings/connectors"; });
    await see(settings.getByRole("button", { name: "连接", exact: true })).toBeVisible();
    await capture(page, `${prefix}-connectors`);
    await settings.getByRole("button", { name: "连接", exact: true }).click();
    const consent = page.getByRole("dialog", { name: "Gmail", exact: true }); await see(consent).toBeVisible();
    await capture(page, `${prefix}-consent`); await pageSurface(consent, mode !== "light");
    await consent.getByRole("button", { name: "取消", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  }, 60_000);
}
