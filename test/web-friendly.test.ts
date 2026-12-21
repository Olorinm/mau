import { afterEach, it, vi, expect } from "vitest";
import { chromium, expect as see } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { alice } from "./fixtures/mau.js";
import { partnersFixture } from "./fixtures/partners.js";

const webRoot = fileURLToPath(new URL("../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it.skipIf(!existsSync(webRoot + "index.html")).each(["light", "dark"] as const)(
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
    const browser = await chromium.launch({ headless: true });
    cleanup.push(() => browser.close());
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
    page.setDefaultTimeout(15000);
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
      if (mixed) {
        const leaderId = (await f.api("/onboarding")).data.leaderId;
        f.respond(async (turn) => {
          if (turn.agentId === leaderId && turn.text.includes("周末"))
            await turn.call("partners", { message: { to: "工程师" } });
          return "ok";
        });
        await page.locator(".opengrove-question").press("Enter");
        await f.until(async () => (await f.api("/onboarding")).data.stage === "discuss", "guide");
        await page.getByText("预填 /discuss", { exact: true }).click();
        await see(page.locator(".rooms-command-prefix")).toHaveText("discuss");
        await see(page.locator(".opengrove-question")).toHaveValue(/^@顾问 @工程师 .*周末/s);
        expect(f.turns[0]!.told.delegation).toContain("partners.message");
      } else {
        await see(page.locator(".mau-guide-skip")).toHaveCount(0);
        await page.locator(".opengrove-question").fill("你好");
        await page.locator(".opengrove-question").press("Enter");
        await see(page.locator(".mau-onb-qdock")).toHaveCount(0);
        await page.goto(f.base + "/#/settings/general");
        await page.getByText("重新体验", {exact:true}).click();
        await see(page.getByText("先试哪一招？")).toBeVisible({timeout:15000});
      }
      expect(errors).toEqual([]);
    } catch (e) {
      console.error(errors, (await page.locator("body").innerText()).slice(-600));
      throw e;
    }
  },
  100000,
);

it.skipIf(!existsSync(webRoot + "index.html")).each([[true, true], [false, true], [true, false], [false, false]])(
  "shows only one update control and drains through the owner API (desktop=%s, source=%s)",
  async (desktop, source) => {
    const f = await partnersFixture(cleanup, { webRoot });
    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
    const messages: any[] = [], requests: unknown[] = [], errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.exposeFunction("nativeMessage", (body: any) => {
      if (body.action === "updateState") messages.push(body);
    });
    await page.addInitScript(native => {
      sessionStorage.setItem("mau.localToken", "alice");
      if (native) Object.assign(window, { webkit: { messageHandlers: { mauNative: { postMessage: (window as any).nativeMessage } } } });
    }, desktop);
    let ready = true;
    await page.route("**/_mau/v1/info", route => route.fulfill({ json: { login: "local" } }));
    await page.route("**/_mau/v1/local/update", route => route.fulfill({ json: ready
      ? source ? { status: "source_install", currentVersion: "1.0.0", sourceBuild: { buildId: "a".repeat(64), builtAt: "2026-01-16T00:10:00Z" }, pid: 42 }
        : { status: "ready", currentVersion: "1.0.0", targetVersion: "1.1.0", pid: 42 }
      : { status: "current", currentVersion: "1.1.0", pid: 43 } }));
    await page.route("**/_mau/v1/local/restart", route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { status: "scheduled" } });
    });
    await page.goto(f.base);
    const button = page.locator('[data-id="update"]');
    if (desktop) {
      await expect.poll(() => messages.at(-1)).toMatchObject({ ready: true, restarting: false, targetVersion: source ? expect.stringContaining("本地新构建") : "v1.1.0" });
      await see(button).toHaveCount(0);
      await page.evaluate(() => {
        window.dispatchEvent(new Event("mau:apply-update"));
        window.dispatchEvent(new Event("mau:apply-update"));
      });
      await expect.poll(() => messages.at(-1)?.restarting).toBe(true);
    } else {
      await see(button).toBeVisible();
      if (source) await see(button).toHaveAccessibleName(/本地新构建/);
      await button.click();
      await see(button).toBeDisabled();
    }
    await see(page.getByText("任务结束后将自动重启更新")).toBeVisible();
    expect(requests).toEqual([{ pid: 42, fromHost: false, ...(source && { expectedServer: "a".repeat(64) }) }]);
    ready = false;
    await page.evaluate(() => window.dispatchEvent(new Event("mau:session-restored")));
    if (desktop) await expect.poll(() => messages.at(-1)?.ready).toBe(false);
    await see(button).toHaveCount(0);
    expect(errors).toEqual([]);
  }, 45_000,
);

it.skipIf(!existsSync(webRoot + "index.html")).each(["light", "dark"] as const)(
  "asks for starter permissions only on an explicit click in %s",
  async (theme) => {
    const f = await partnersFixture(cleanup, {
      webRoot,
      runtimes: { "personal--bypass": { available: true, permissionVariant: { mode: "bypass", baseId: "personal" } } },
    });
    await f.service.delete(alice, f.agent.id);
    const browser = await chromium.launch({ headless: true });
    cleanup.push(() => browser.close());
    const page = await browser.newPage({
      locale: "zh-CN", colorScheme: theme, reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders(),
      viewport: { width: 1320, height: 850 },
    });
    const errors: string[] = [], submissions: unknown[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    page.on("request", (req) => {
      if (req.url().endsWith("/onboarding/permission")) submissions.push(req.postDataJSON());
    });
    await page.goto(f.base);
    await page.getByText("带这支小队开工").click();
    const dock = page.locator(".mau-onb-qdock");
    await see(dock.getByText(/本机模式无隔离/)).toBeVisible({ timeout: 35000 });
    await see(dock.locator(".selected")).toHaveCount(0);
    const mode = async () => (await f.api("/preferences")).data.data["partners.defaultPermissionMode"];
    expect(await mode()).toBe("default");
    expect(submissions).toEqual([]);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    if (process.env.MAU_SHOTS) {
      await page.screenshot({ path: process.env.MAU_SHOTS + "/onboarding-" + theme + ".png", animations: "disabled" });
    }
    const bypass = theme === "light", choice = bypass ? "bypass" : "default";
    await dock.getByRole("button", { name: bypass ? /全部跳过审批（更流畅）· 推荐/ : /按需询问/ }).click();
    await see(dock.getByText("先试哪一招？")).toBeVisible({ timeout: 15000 });
    expect(submissions).toEqual([{ version: 1, preferenceVersion: 0, choice, ...(bypass ? { confirmBypass: true } : {}) }]);
    expect(await mode()).toBe(choice);
    for (const agent of f.service.agents(alice)) expect(f.mau.environments.permissionMode(agent.id)).toBe(choice);
    expect(f.turns).toHaveLength(0);
    expect(errors).toEqual([]);
  }, 60000,
);

it.skipIf(!existsSync(webRoot + "index.html")).each(["permission", "start"])(
  "ends onboarding with default permissions when skipping the %s card", async card => {
    const f = await partnersFixture(cleanup, {
      webRoot, runtimes: { "personal--bypass": { available: true, permissionVariant: { mode: "bypass", baseId: "personal" } } },
    });
    await f.service.delete(alice, f.agent.id);
    const browser = await chromium.launch({ headless: true });
    cleanup.push(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", extraHTTPHeaders: f.edgeHeaders() });
    let attempts = 0;
    await page.route("**/onboarding/action", route => {
      expect(route.request().postDataJSON().action).toBe("skip");
      if (++attempts === 1 && card === "permission")
        return route.fulfill({ status: 409, json: { error: "onboarding_changed" } });
      return route.continue();
    });
    await page.goto(f.base);
    await page.getByText("带这支小队开工").click();
    const dock = page.locator(".mau-onb-qdock");
    await see(dock.getByText(/本机模式无隔离/)).toBeVisible({ timeout: 35000 });
    if (card === "start") {
      await dock.getByRole("button", {name:/按需询问/}).click();
      await see(dock.getByText("先试哪一招？")).toBeVisible();
    }
    await dock.locator(".thread-question-skip").click();
    await see(dock).toHaveCount(0);
    expect((await f.api("/onboarding")).data.stage).toBe("done");
    expect((await f.api("/preferences")).data.data["partners.defaultPermissionMode"]).toBe("default");
    for (const agent of f.service.agents(alice)) expect(f.mau.environments.permissionMode(agent.id)).toBe("default");
    expect(attempts).toBe(card === "permission" ? 2 : 1);
    expect(f.turns).toHaveLength(0);
  }, 60000,
);

it.skipIf(!existsSync(webRoot + "index.html"))("lets the owner copy installation and login commands and sends only the approved action on local macOS", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  await f.service.delete(alice, f.agent.id);
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  const commands = {
    agy: "curl -fsSL https://antigravity.google/cli/install.sh | bash && agy login",
    claude: "curl -fsSL https://claude.ai/install.sh | bash && claude auth login",
    codex: "npm install -g @openai/codex && codex login",
  };
  const actions: unknown[] = [];
  let local = true, installed = false, ready = false, plans = 0, refreshes = 0;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => sessionStorage.setItem("test-copy", value),
    } });
  });
  await page.route("**/starter-teams/plan*", route => {
    if (route.request().url().endsWith("?refresh=1")) refreshes++;
    plans++;
    return route.fulfill({ json: {
    enabled: true, canOpenTerminal: local, kernels: ready ? Object.keys(commands) : [],
    report: { kernels: ["agy", "claude", "codex"].map(kernel => ({
      kernel, installed, auth: ready ? "authenticated" : kernel === "agy" ? "timeout" : "unauthenticated", installCommand: installed ? undefined : commands[kernel as keyof typeof commands],
    })) },
    seats: ["leader", "advisor", "engineer"].map((role, i) =>
      ({ role, preferred: Object.keys(commands)[i], ...(ready ? { kernel: Object.keys(commands)[i] } : {}), state: ready ? "active" : "waiting", duty: role })),
    } });
  });
  await page.route("**/starter-teams/login", route => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({ json: { opened: true } });
  });
  await page.goto(f.base);
  const modal = page.locator(".mau-onb-login");
  const install = modal.getByRole("button", { name: "打开终端安装并登录" });
  await see(page.locator(".mau-onb-seat-wait").first()).toHaveText("Antigravity · 未安装");
  await page.getByRole("button",{name:"重新检测"}).click();
  await expect.poll(()=>refreshes).toBe(1);
  for (const loginOnly of [false, true]) {
    if (loginOnly) {
      installed = true;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await see(page.locator(".mau-onb-seat-wait").first()).toHaveText("Antigravity · 检测超时", { timeout: 2500 });
    }
    for (const [index, [kernel, command]] of Object.entries(commands).entries()) {
      await page.locator(".mau-onb-seat-main").nth(index).click();
      await see(modal).not.toContainText("刷新");
      await modal.locator(".mau-onb-command").click();
      expect(await page.evaluate(() => sessionStorage.getItem("test-copy"))).toBe(loginOnly ? command.split(" && ")[1] : command);
      expect(actions).toHaveLength(index + (loginOnly ? 3 : 0));
      await (loginOnly ? modal.getByRole("button", { name: "打开终端登录" }) : install).click();
      await see(modal).toHaveCount(0);
      await expect.poll(()=>refreshes).toBeGreaterThan(actions.length);
      expect(actions.at(-1)).toEqual(loginOnly ? { kernel } : { kernel, install: true });
    }
  }
  ready = true;
  await see(page.locator('.mau-onb-seat[data-state="active"]')).toHaveCount(3, { timeout: 8500 });
  const settled = plans;
  await page.waitForTimeout(4500);
  expect(plans).toBe(settled);
  ready = installed = false;
  local = false;
  await page.reload();
  await page.locator(".mau-onb-seat-main").nth(1).click();
  await see(modal.locator("code")).toHaveText(commands.claude);
  await see(install).toHaveCount(0);
  expect(actions).toHaveLength(6);
}, 60000);

it.skipIf(!existsSync(webRoot + "index.html"))("silently reconnects preferences and never offers guessed permissions", async () => {
  const f = await partnersFixture(cleanup, { webRoot });
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", extraHTTPHeaders: f.edgeHeaders() });
  const reads: number[] = [], writes: string[] = [];
  let available = false;
  await page.route("**/preferences", async route => {
    if (route.request().method() !== "GET") {
      writes.push(route.request().method());
      return route.abort();
    }
    reads.push(Date.now());
    // An endpoint failure exercises the read backoff independently of the global 502/503/504 transport probe.
    if (!available) return route.fulfill({ status: 500, json: { error: "request_failed" } });
    const snapshot = await (await route.fetch()).json();
    snapshot.data["partners.defaultPermissionMode"] = "ask";
    return route.fulfill({ json: snapshot });
  });
  await page.goto(f.base + "/#/settings/collaboration");
  const settings = page.getByRole("dialog", { name: "设置" });
  await see(settings).toBeVisible();
  await see.poll(() => reads.length).toBeGreaterThanOrEqual(2);
  expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(900);
  await see(settings).not.toContainText(/重试|读取失败|新建伙伴默认权限/);
  available = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await see(settings.getByRole("combobox", { name: "新建伙伴默认权限" })).toContainText("按需询问");
  expect(writes).toEqual([]);
}, 30000);
