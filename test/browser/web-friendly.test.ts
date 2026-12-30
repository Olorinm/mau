import { see, session, theme } from "./session.js";
import { afterEach, it, vi, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { alice } from "../fixtures/mau.js";
import { partnersFixture } from "../fixtures/partners.js";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it.each([theme])(
  "builds a team from an empty room and uses native onboarding and settings in %s",
  async (theme) => {
    const mixed = theme === "dark";
    const f = await partnersFixture(cleanup, {
      webRoot,
      ...(mixed
        ? {
            runtimes: { claude: { kernel: "claude", model: "claude-main" } },
            profile: { otherKernels: [{ kernel: "claude", runtimeId: "claude" }] },
          }
        : {}),
    });
    await f.service.delete(alice, f.agent.id);
    const browser = session(cleanup);
    const page = await browser.newPage({
      locale: "zh-CN",
      colorScheme: theme,
      reducedMotion: "reduce",
      extraHTTPHeaders: f.edgeHeaders(),
      viewport: { width: 1520, height: 920 },
    });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("response", (res) => {
      if (res.status() >= 400 && /preferences|onboarding|starter-teams/.test(res.url()))
        errors.push(res.status() + " " + res.url());
    });
    try {
      await page.goto(f.base);
      await see(page.getByText("你的第一支小队")).toBeVisible({ timeout: 30000 });
      await see(page.locator(".mau-onb-preview")).toHaveCount(0);
      await see(page.locator('.mau-onb-seat[data-state="waiting"]')).toHaveCount(mixed ? 0 : 1);
      if (process.env.MAU_SHOTS) await page.screenshot({ path: process.env.MAU_SHOTS + "/" + theme + "-team.png" });
      await page.getByText("带这支小队开工").click();
      await see(page.getByText("先试哪一招？")).toBeVisible({ timeout: 35000 });
      expect(f.service.agents(alice)).toHaveLength(mixed ? 3 : 2);
      await see(page.locator(".mau-roster-seat")).toHaveCount(mixed ? 0 : 1);
      await see(page.locator(".mau-onb-qdock").getByText("/discuss", { exact: true })).toHaveCount(mixed ? 1 : 0);
      await page.locator(".mau-onb-qdock").getByText("开话题", { exact: true }).click();
      await see(page.locator(".rooms-command-prefix")).toHaveText("thread");
      await see(page.locator(".opengrove-question")).toHaveValue(/记账/);
      expect(f.turns).toHaveLength(0);
      await page.locator(".mau-onb-qdock").getByText("派活", { exact: true }).click();
      await see(page.locator(".rooms-command-prefix")).toHaveCount(0);
      await see(page.locator(".opengrove-question")).toHaveValue(/周末/);
      expect(f.turns).toHaveLength(0);
      await page.goto(f.base + "/#/settings/general");
      await page.getByLabel("对话字号", { exact: true }).click();
      await page.getByRole("option", { name: "大", exact: true }).click();
      await see(page.locator("html")).toHaveAttribute("data-mau-font", "large");
      await page.getByLabel("消息宽度", { exact: true }).click();
      await page.getByRole("option", { name: "宽屏", exact: true }).click();
      await see(page.locator("html")).toHaveAttribute("data-mau-reading", "wide");
      await page.getByText("对话与协作", { exact: true }).first().click();
      await page.getByLabel("新建伙伴默认权限", { exact: true }).click();
      await page.getByRole("option", { name: /跳过审批/ }).click();
      expect((await f.api("/preferences")).data.data["partners.defaultPermissionMode"]).toBe("default");
      await page.getByText("默认跳过审批", { exact: true }).click();
      await expect
        .poll(async () => (await f.api("/preferences")).data.data["partners.defaultPermissionMode"])
        .toBe("bypass");
      await page.getByText("恢复默认", { exact: true }).click();
      await expect
        .poll(async () => (await f.api("/preferences")).data.data["partners.defaultPermissionMode"])
        .toBe("default");
      await page.keyboard.press("Escape");
      const widths = await page
        .locator(".room-chat-stream,.room-composer-og")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
      expect(widths.length).toBeGreaterThanOrEqual(2);
      expect(Math.abs(widths[0]! - widths[1]!)).toBeLessThan(2);
      expect(errors).toEqual([]);
      if (process.env.MAU_SHOTS) await page.screenshot({ path: process.env.MAU_SHOTS + "/" + theme + ".png" });
      const input = page.locator(".opengrove-question");
      const example = await input.inputValue();
      if (mixed) {
        const leaderId = (await f.api("/onboarding")).data.leaderId;
        f.respond(async (turn) => {
          if (turn.agentId === leaderId && turn.text.includes("周末"))
            await turn.call("partners", { message: { to: "工程师" } });
          return "ok";
        });
        const edited = example.replace("三个", "两个");
        expect(edited).not.toEqual(example);
        await input.fill(edited);
        await input.press("Enter");
        await f.until(async () => (await f.api("/onboarding")).data.stage === "discuss", "guide");
        await page.getByText("预填 /discuss", { exact: true }).click();
        await see(page.locator(".rooms-command-prefix")).toHaveText("discuss");
        await see(page.locator(".opengrove-question")).toHaveValue(/^@顾问 @工程师 .*周末/s);
        expect(f.turns[0]!.text).toContain("partners.message");
        expect(f.turns[0]!.text).toContain(edited);
      } else {
        await see(page.locator(".mau-guide-skip")).toHaveCount(0);
        const sendOrdinary = async (text: string) => {
          const index = f.turns.length;
          await input.fill(text);
          await input.press("Enter");
          await expect.poll(() => f.turns[index]?.text).toBe(text);
          await expect.poll(async () => (await f.api("/onboarding")).data.stage).toBe("done");
          await see(page.locator(".mau-onb-qdock")).toHaveCount(0);
        };
        await sendOrdinary("你好");
        await page.goto(f.base + "/#/settings/general");
        await page.getByText("重新体验", {exact:true}).click();
        await see(page.getByText("先试哪一招？")).toBeVisible({timeout:15000});
        await page.locator(".mau-onb-qdock").getByText("派活", { exact: true }).click();
        await see(input).toHaveValue(example);
        await input.clear();
        // Even pasting back the same text must not restore a cleared delegation.
        await sendOrdinary(example);
      }
      expect(errors).toEqual([]);
    } catch (e) {
      console.error(errors, (await page.locator("body").innerText()).slice(-600));
      throw e;
    }
  },
  100000,
);
