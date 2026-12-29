import { see, session } from "./session.js";
import { afterEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { type Page } from "@playwright/test";
import { mauFixture } from "../fixtures/mau.js";

// Browser acceptance for the built console.
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

type Fixture = Awaited<ReturnType<typeof mauFixture>>;
/** The console opened from the Access session: Cloudflare adds the JWT to every request, the console sends no token. */
async function browser(f: Fixture, claims: Record<string, unknown> = {}) {
  const instance = session(cleanup);
  const context = await instance.newContext({
    locale: "zh-CN",
    reducedMotion: "reduce",
    viewport: { width: 1200, height: 900 },
    extraHTTPHeaders: f.edgeHeaders(claims),
  });
  const authorization: string[] = [];
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const value = request.headers()["authorization"];
    if (value) authorization.push(value);
  });
  await page.goto(f.base);
  return { page, context, authorization, errors };
}

// Conversations are served by Router's owner ledger; without these flags the console has no conversation page.
/** A partner's conversation in the roster. */
const agentChip = (page: Page, agentId: string) =>
  page.locator(`.mau-roster-row[data-chat-key="agent:${agentId}"]`);
/** The partner profile in the people panel (the former contacts detail); the current partner's figure opens it. */
const profileCard = (page: Page) =>
  page.getByRole("complementary", { name: "伙伴资料" });
/** The profile's sections are icon tabs: 状态, 消息渠道, 能力 and 配置. */
const profileTab = (page: Page, name: string) =>
  profileCard(page).getByRole("group", { name: "伙伴资料分类" }).getByRole("button", { name, exact: true }).click();
/** The environment state shown on the 状态 tab. */
const profileState = (page: Page) => profileCard(page).locator(".agent-status-line").first();

it(
  "opens from the Access session, provisions an agent, controls its environment, connects a channel and signs out",
  async () => {
    // What the partner's kernel reports: its models, and the levels of each.
    const host = (url: URL) => url.pathname.endsWith("/runtimes/discover") ? Response.json({ id: "personal", kernel: "codex", model: "large",
      effortSetting: "effort", speedSetting: "serviceTier",
      modelOptions: [{ id: "large", displayName: "Large", efforts: ["low", "high"], speeds: ["default", "priority"], defaultSpeed: "priority" }, { id: "small", displayName: "Small", efforts: ["low"] }] })
      : Response.json({ error: "fixture_unknown_path" }, { status: 404 });
    const f = await mauFixture(cleanup, { webRoot, host });
    const home = await fetch(f.base + "/");
    expect(home.headers.get("content-security-policy")).toContain("connect-src 'self';");
    for (const path of ["/health/live", "/HEALTH/live/"]) {
      const health = await fetch(f.base + path);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: "ok",
        component: "agent-service",
      });
    }
    const unknownHealth = await fetch(f.base + "/health/missing");
    expect(unknownHealth.status).toBe(404);
    expect(await unknownHealth.json()).toEqual({ error: "not_found" });
    expect(
      (
        await fetch(f.base + "/_mau/v1/missing", {
          headers: f.edgeHeaders(),
        })
      ).status,
    ).toBe(404);
    const { page, authorization, errors } = await browser(f);

    // No sign-in step: the account is the Access identity.
    await see(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
    await see(page.getByLabel("密码")).toHaveCount(0);
    await see(page.getByRole("button", { name: "应用", exact: true })).toHaveCount(0);
    // The roster selects the conversation. Its title opens the partner profile.
    for (const name of ["通讯录", "文件"])
      await see(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    const helper = agentChip(page, f.agent.id);
    await see(helper).toHaveAttribute("title", "helper");
    await see(helper.locator(".agent-pixel-avatar")).toBeVisible();
    await helper.click();
    await see(helper).toHaveAttribute("aria-current", "true");
    await helper.click();
    await see(helper).toHaveAttribute("aria-current", "true");
    await see(profileCard(page)).toHaveCount(0);
    await page.locator("button.mau-chat-title").click();
    const profile = profileCard(page);
    await see(profile.getByRole("heading", { name: "helper" })).toBeVisible();
    await see(profileState(page)).toContainText(
      "未配置环境",
    );

    // A new partner is created from the "+" of the 伙伴 section in the full list of conversations.
    if (await page.locator('.mau-roster[data-view="profile"]').count()) await page.locator(".mau-roster-back").click();
    // One "+" at the top of the list adds a partner or a group.
    await page.getByRole("complementary", { name: "全部对话" }).getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("menuitem", { name: "新建伙伴", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新建伙伴" });
    await dialog.getByLabel("名称").fill("Writer");
    await see(dialog.getByRole("button", { name: "创建" })).toBeEnabled();
    await dialog.getByLabel("名称").fill("bad/name");
    await see(dialog.getByRole("button", { name: "创建" })).toBeDisabled();
    await dialog.getByLabel("名称").fill("writer");
    // One page, without tabs: the only environment profile is selected, its name and kernel shown in full.
    await see(dialog.getByRole("tab")).toHaveCount(0);
    const cloud = dialog.getByRole("group", { name: "环境方案" }).getByRole("button", { name: "Cloud codex", exact: true });
    await see(cloud).toHaveAttribute("aria-pressed", "true");
    await see(cloud.locator("strong")).toHaveText("Cloud");
    await see(cloud.locator("small")).toHaveText("codex");
    expect(await cloud.evaluate((option) => [...option.children].every((part) => part.scrollWidth <= part.clientWidth && part.clientWidth > 30))).toBe(true);
    await dialog.getByRole("button", { name: "创建" }).click();
    // The new partner's conversation opens; its figure opens its profile.
    const writer = page.locator(".mau-chat-title");
    await see(writer).toHaveAttribute("title", "writer");
    expect(await writer.getAttribute("data-chat-key")).toMatch(/^agent:.+/);
    await writer.click();
    await see(profile.getByRole("heading", { name: "writer" })).toBeVisible();
    await see(profileState(page)).toContainText(
      "可用",
      { timeout: 10_000 },
    );

    await page.getByRole("button", { name: "暂停" }).click();
    await see(profileState(page)).toContainText(
      "已暂停",
      { timeout: 10_000 },
    );
    await see(page.getByText("已手动暂停")).toBeVisible();
    await page.getByRole("button", { name: "恢复" }).click();
    await see(profileState(page)).toContainText(
      "可用",
      { timeout: 10_000 },
    );

    await profileTab(page, "消息渠道");
    await page
      .getByRole("button", { name: "连接渠道", exact: true })
      .first()
      .click();
    const connect = page.getByRole("dialog", { name: "连接渠道" });
    for (const name of ["飞书", "微信", "Telegram"])
      await see(connect.getByRole("button", { name, exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await see(page.getByRole("dialog")).toHaveCount(0);

    await profileTab(page, "状态");
    await page.getByRole("button", { name: "运行自检" }).click();
    await see(page.getByRole("button", { name: "运行自检" })).toBeEnabled();
    // Router reports the Host check in its own words; the console shows it with a localized status.
    const hostCheck = page.locator(".agent-list-row", {
      hasText: "HTTP service and runtime exist",
    });
    await see(hostCheck).toContainText("通过");

    await profileTab(page, "配置");
    // Model and effort are chosen from what the kernel reports; an effort the new model lacks returns to its default.
    const choose = async (name: string, option: string) => {
      await profile.getByRole("combobox", { name, exact: true }).click();
      await page.getByRole("option", { name: option, exact: true }).click();
    };
    const partners = (await (await fetch(f.base + "/_mau/v1/agents", { headers: f.edgeHeaders() })).json()).data as Array<{ agent: { id: string; name: string } }>;
    const writerId = partners.find((item) => item.agent.name === "writer")!.agent.id;
    const saved = async () => (await (await fetch(`${f.base}/_mau/v1/agents/${writerId}/model-settings`, { headers: f.edgeHeaders() })).json()).selection;
    await see(profile.getByRole("combobox", { name: "模型", exact: true })).toContainText("Large");
    await choose("思考强度", "高");
    await see(profile.getByRole("combobox", { name: "思考强度", exact: true })).toContainText("高");
    expect(await saved()).toEqual({ effort: "high" });
    const speed = profile.getByRole("combobox", { name: "生成速度", exact: true });
    await see(speed).toContainText("快速");
    await choose("生成速度", "标准");
    await see(speed).toContainText("标准");
    expect(await saved()).toEqual({ effort: "high", speed: "standard" });
    await speed.click();
    await page.getByRole("option", { name: /^快速/ }).click();
    await see(speed).toContainText("快速");
    expect(await saved()).toEqual({ effort: "high", speed: "fast" });
    await choose("模型", "Small");
    await see(profile.getByRole("combobox", { name: "模型", exact: true })).toContainText("Small");
    await see(profile.getByRole("combobox", { name: "思考强度", exact: true })).toContainText("默认");
    await see(speed).toHaveCount(0);
    expect(await saved()).toEqual({ model: "small" });
    await page.getByRole("button", { name: "销毁环境" }).click();
    const destroy = page.getByRole("dialog", {
      name: "销毁 writer 的运行环境？",
    });
    await see(destroy).toContainText("无法恢复");
    await destroy.getByRole("button", { name: "销毁环境" }).click();
    await profileTab(page, "状态");
    await see(profileState(page)).toContainText(
      "已销毁",
      { timeout: 10_000 },
    );
    expect(f.cloud.size).toBe(0);

    await page.getByRole("button", { name: "我", exact: true }).click();
    await page.getByRole("combobox", { name: "语言" }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    await page.getByRole("button", { name: "Close settings" }).click();
    await see(
      page.getByRole("button", { name: "Conversations", exact: true }),
    ).toBeVisible();
    await see(
      page.getByRole("button", { name: "Contacts", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Me", exact: true }).click();
    // Sign-out ends the Access session: the console navigates to the logout URL `/info` names, and nowhere else.
    await page.route("**/cdn-cgi/access/logout", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>signed out</title>" }),
    );
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL(f.base + "/cdn-cgi/access/logout");
    await see(page).toHaveTitle("signed out");
    expect(authorization).toEqual([]);
    expect(errors).toEqual([]);
  },
  60_000,
);

it("opens settings as a deep-linkable modal with messaging channels and connectors", async () => {
  const f = await mauFixture(cleanup, {webRoot});
  const {page, errors} = await browser(f);
  // Reload after account discovery and the requests it triggers. WebKit reports an
  // interrupted response as a page error even for this same-origin navigation.
  await see(page.getByRole("button", { name: "我", exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.reload();
  // One 设置 entry replaces 连接器 / 扩展 / 设置 in the main navigation.
  for (const name of ["连接器", "扩展"]) await see(page.getByRole("button", {name, exact:true})).toHaveCount(0);
  await page.getByRole("button", { name: "我", exact: true }).click();
  const settings = page.getByRole("dialog", {name:"设置"});
  await see(settings.getByRole("heading", {name:"通用"})).toBeVisible();
  await see(page).toHaveURL(/#\/settings\/general$/);
  await settings.getByRole("button", {name:"连接器", exact:true}).click();
  await see(page).toHaveURL(/#\/settings\/connectors$/);
  // Without a connector service nothing is offered and there is no fake consent button.
  await see(settings.getByText("连接器服务尚未配置")).toBeVisible();
  await see(settings.getByRole("button", {name:"连接", exact:true})).toHaveCount(0);
  await settings.getByRole("button", {name:"消息渠道", exact:true}).click();
  await see(settings.getByRole("heading", {name:"helper", exact:true})).toBeVisible();
  await settings.getByRole("button", {name:"连接飞书", exact:true}).click();
  await see(settings.getByRole("heading", {name:"连接飞书"})).toBeVisible();
  const appId = settings.getByLabel("已有应用 App ID");
  await appId.click();
  await see(appId).toHaveCSS("outline-style", "none");
  await see(appId).toHaveCSS("box-shadow", /inset/);
  const domain = settings.getByRole("radio").first();
  await domain.focus();
  const chip = (await domain.boundingBox())!;
  expect(chip.width).toBeCloseTo(chip.height, 0);
  await see(domain).toHaveCSS("outline-style", "none");
  await settings.getByRole("button", {name:"消息渠道", exact:true}).last().click();
  await see(settings.getByRole("heading", {name:"消息渠道"})).toBeVisible();
  for (const [name, heading] of [["身份与配对", "身份与配对"], ["数据控制", "数据控制"], ["帮助与法律", "帮助与法律"]]) {
    await settings.getByRole("button", {name, exact:true}).click();
    await see(settings.getByRole("heading", {name:heading, exact:true})).toBeVisible();
  }
  await see(settings.getByRole("link", {name:/查看/})).toHaveAttribute("href", "https://www.openmau.com/privacy.html");
  // A reload keeps the page; closing removes it from the URL.
  await page.evaluate(() => { location.hash = "#/settings/channels"; });
  await page.reload();
  await see(page.getByRole("dialog", {name:"设置"}).getByRole("heading", {name:"消息渠道"})).toBeVisible();
  await page.getByRole("button", {name:"关闭设置"}).click();
  await see(page.getByRole("dialog")).toHaveCount(0);
  await see(page).toHaveURL(f.base + "/");
  // Mobile: full screen, the navigation is the first page and each page has a back button.
  await page.setViewportSize({width:390, height:844});
  // On a phone the account is beside the mark, above the list of conversations.
  await page.locator(".mau-roster-account").click();
  const mobile = page.getByRole("dialog", {name:"设置"});
  await see(mobile.getByRole("navigation", {name:"设置"})).toBeVisible();
  await expect.poll(() => mobile.boundingBox()).toEqual({x:0, y:0, width:390, height:844});
  await mobile.getByRole("button", {name:"通用", exact:true}).click();
  await see(mobile.getByRole("heading", {name:"通用"})).toBeVisible();
  await mobile.getByRole("button", {name:"返回"}).click();
  await see(mobile.getByRole("navigation", {name:"设置"})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
}, 90_000);

it("connects Gmail after consent, returns to its page, edits permissions and gates uncertain disconnects", async () => {
  const f = await mauFixture(cleanup, { webRoot });
  const { page, errors } = await browser(f);
  let state = "authorization_required", failed = false, legacy = true;
  const mutations: Array<[string, unknown]> = [];
  const operation = (id: string, labelZh: string, risk: string, setting: string, extra = {}) =>
    ({ id, label: id, labelZh, risk, setting, default: setting, available: true, ...extra });
  let send = "ask";
  const policy = () => ({ groups: [
    { id: "read", label: "Read", labelZh: "读取权限", operations: [operation("gmail.read", "阅读邮件", "read", "allow")] },
    { id: "write", label: "Write", labelZh: "写入和删除权限", operations: [operation("gmail.send", "发邮件", "write", send),
      operation("gmail.labels.write", "管理标签", "write", "ask", { available: false, unavailableReason: "scope_required", grantable: true })] },
  ], background: [operation("gmail.sync", "后台同步", "read", "deny", { available: false, unavailableReason: "not_supported", grantable: false })] });
  // The provider callback completes the authorization before it lands back on the console.
  await page.route("https://accounts.google.com/**", route => {
    state = "connected";
    // WebKit cannot fulfill synthetic 302 responses. Navigate from the stub consent page.
    return route.fulfill({ contentType: "text/html",
      body: `<script>location.replace(${JSON.stringify(f.base + "/?view=connectors&oauth=connected")})</script>` });
  });
  await page.route("**/_mau/v1/connector-accounts**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith("/connector-accounts")) return route.fulfill({ json: { configured: true, data: [
      { id: "work-gmail", kind: "google", label: "Gmail", state, verification: "none", scopes: [], assignedAgents: [f.agent.id], permission: "read-only",
        ...(state === "connected" ? { account: { email: "alice@example.test" } } : {}) },
      { id: "work-calendar", kind: "google", label: "Google 日历", state: "needs_setup", verification: "none", scopes: [] }] } });
    if (path.endsWith("/policy") && request.method() === "GET") return legacy ? route.fulfill({ status: 404, json: { error: "not_found" } }) : route.fulfill({ json: policy() });
    const action = path.endsWith("/policy") ? "policy" : path.endsWith("/policy/reset") ? "reset" : path.split("/").at(-1)!;
    mutations.push([action, request.postDataJSON()]);
    if (action === "policy") { send = request.postDataJSON().settings["gmail.send"]; return route.fulfill({ json: policy() }); }
    if (action === "reset") { send = "ask"; return route.fulfill({ json: policy() }); }
    if (action === "connect" && request.postDataJSON().operations) return route.fulfill({ status: 400, json: { error: "invalid_request" } });
    if (action === "connect") return route.fulfill({ json: { state, verification: "none", scopes: [], authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture" } });
    if (action === "disconnect" && !failed) { failed = true; return route.fulfill({ status: 409, json: { error: "connector_action_unknown" } }); }
    state = action === "disconnect" ? "disconnected" : "connected";
    return route.fulfill({ json: { state, verification: state === "connected" ? "oauth" : "none", scopes: state === "connected" ? ["gmail.readonly"] : [] } });
  });
  await page.reload();
  await page.getByRole("button", { name: "我", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "连接器", exact: true }).click();
  // Coming-soon apps are hidden; there are no featured cards, and each row shows its status.
  await see(settings.getByRole("button", { name: "Google 日历", exact: true })).toHaveCount(0);
  await see(settings.getByRole("heading", { name: "精选" })).toHaveCount(0);
  await see(settings.locator(".agent-status-line").first()).toBeVisible();
  // Unsupported policies expose no controls or manual retry prompt.
  await settings.getByRole("button", { name: "Gmail", exact: true }).click();
  await see(settings.getByRole("heading", { name: "Gmail" })).toBeVisible();
  await see(page).toHaveURL(/#\/settings\/connectors\/gmail$/);
  await see(settings.getByText(/无法读取权限设置|重试/)).toHaveCount(0);
  await see(settings.getByRole("combobox")).toHaveCount(0);
  await see(settings.getByRole("button", { name: "重置为默认" })).toHaveCount(0);
  await settings.getByRole("button", { name: "所有连接器" }).click();
  legacy = false;
  await settings.getByRole("button", { name: "连接", exact: true }).click();
  const consent = page.getByRole("dialog", { name: "Gmail" });
  await see(consent).not.toContainText("不会进入伙伴的沙箱");
  await see(consent).toContainText("尚未收到权限清单");
  await see(consent).toContainText("写入操作按你的设置请求批准");
  await see(consent.getByRole("link", { name: "隐私政策" })).toHaveAttribute("href", "https://www.openmau.com/privacy.html");
  await consent.getByRole("button", { name: "取消", exact: true }).click();
  expect(mutations).toEqual([]);
  await settings.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("dialog", { name: "Gmail" }).getByRole("button", { name: "继续", exact: true }).click();
  // The OAuth callback lands on /?view=connectors&oauth=connected and reopens the page the owner started from.
  await see(page.getByText("授权完成，连接器已连接", { exact: true })).toBeVisible();
  await see(page).toHaveURL(f.base + "/#/settings/connectors/gmail");
  const detail = page.getByRole("dialog", { name: "设置" });
  // Checked automatically on open; no "check connection" button.
  await see(detail.getByText("alice@example.test")).toBeVisible();
  await see(detail.getByRole("button", { name: "检查连接" })).toHaveCount(0);
  expect(mutations.map(([action]) => action)).toEqual(["connect", "check"]);
  await see(detail.getByRole("combobox", { name: "发邮件" })).toHaveText(/请求/);
  await see(detail.getByText("在定时任务和委派工作中，设为「请求」的操作会被拒绝。")).toBeVisible();
  await see(detail.getByText("后台同步")).toBeVisible();
  await detail.getByRole("combobox", { name: "发邮件" }).click();
  await page.getByRole("option", { name: "允许", exact: true }).click();
  const allow = page.getByRole("dialog", { name: "允许「发邮件」？" });
  await see(allow).toContainText("以后伙伴执行此操作不会再询问你。");
  await allow.getByRole("button", { name: "允许", exact: true }).click();
  await see(detail.getByRole("combobox", { name: "发邮件" })).toHaveText(/允许/);
  expect(mutations.at(-1)).toEqual(["policy", { settings: { "gmail.send": "allow" } }]);
  await detail.getByRole("button", { name: "添加", exact: true }).click();
  await see(page.getByText("暂时无法添加这项权限。")).toBeVisible();
  expect(mutations.at(-1)).toEqual(["connect", { operations: ["gmail.labels.write"] }]);
  await detail.getByRole("button", { name: "重置为默认" }).click();
  await page.getByRole("dialog", { name: "重置为默认权限？" }).getByRole("button", { name: "重置", exact: true }).click();
  await see(detail.getByRole("combobox", { name: "发邮件" })).toHaveText(/请求/);
  // An unconfirmed disconnect must be checked before anything else; nothing is retried automatically.
  await detail.getByRole("button", { name: "断开", exact: true }).click();
  await page.getByRole("dialog", { name: "断开Gmail？" }).getByRole("button", { name: "断开", exact: true }).click();
  await see(detail.getByText("无法确认连接状态")).toBeVisible();
  await see(detail.getByRole("button", { name: "断开", exact: true })).toHaveCount(0);
  await detail.getByRole("button", { name: "重新检查" }).click();
  await detail.getByRole("button", { name: "断开", exact: true }).click();
  await page.getByRole("dialog", { name: "断开Gmail？" }).getByRole("button", { name: "断开", exact: true }).click();
  await see(detail.getByRole("button", { name: "连接Gmail" })).toBeVisible();
  expect(mutations.map(([action]) => action)).toEqual(["connect", "check", "policy", "connect", "reset", "disconnect", "check", "disconnect"]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
