import { see, session } from "./session.js";
import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { partnersFixture } from "../fixtures/partners.js";
import { alice } from "../fixtures/mau.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const page = { name: "Notes", html: "<h1>Notes</h1>", methods: [] };
const create = { action: "create", ...page };

it("runs an opaque frame and synchronizes records and page versions across two windows", async () => {
  const f = await partnersFixture(cleanup, { webRoot }), apps = f.mau.miniApps, agent = f.agent.id;
  const { guide } = await apps.execute(alice, agent, { action: "guide" }) as { guide: string };
  const sample = guide.slice(guide.indexOf("let seq"), guide.indexOf("Use data_list"));
  const html = `<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;padding:24px;color-scheme:light dark;background:Canvas;color:CanvasText}</style>
    <h1>Notes</h1><pre></pre><script>${sample}
    addEventListener("message", async e => {
      if (e.data?.result?.hostContext) document.body.dataset.theme = e.data.result.hostContext.theme;
      if (e.data?.method === "ui/notifications/host-context-changed") document.body.dataset.theme = e.data.params.theme;
      if (e.data?.method === "notifications/resources/updated")
        document.querySelector("pre").textContent = JSON.stringify((await rpc("tools/call",{name:"data_list"})).structuredContent);
    });
    </script>`;
  const app = await apps.execute(alice, agent, { ...create, html }) as { url: string; id: string; version: number };
  const browser = session(cleanup);
  const errors: string[] = [];
  const windows = await Promise.all((["light", "dark"] as const).map(async colorScheme => {
    const tab = await browser.newPage({ locale: "zh-CN", colorScheme, extraHTTPHeaders: f.edgeHeaders(), reducedMotion: "reduce" });
    tab.on("pageerror", e => errors.push(e.message));
    const preference = colorScheme === "dark" ? "light" : "dark";
    await tab.addInitScript(theme => { if (window === top) localStorage.setItem("mau.theme", theme); }, preference);
    await tab.goto(new URL(app.url, f.base).href);
    const frame = tab.frameLocator("iframe");
    await see(frame.locator("pre")).toContainText('"data":[]', { timeout: 12000 });
    expect(await frame.locator("body").evaluate(() => {
      try { return parent.document.title; } catch { return window.origin; }
    })).toBe("null");
    await see(frame.locator("body")).toHaveAttribute("data-theme", preference);
    await see(tab.getByRole("button", { name: "刷新" })).toHaveCount(0);
    await tab.getByRole("button", { name: "删除" }).click();
    await see(tab.getByText("删除应用？")).toBeVisible();
    await tab.keyboard.press("Escape");
    await see(tab.getByText("删除应用？")).toHaveCount(0);
    await tab.evaluate(next => window.dispatchEvent(new StorageEvent("storage", { key: "mau.theme", newValue: next })), colorScheme);
    await see(frame.locator("body")).toHaveAttribute("data-theme", colorScheme);
    return frame;
  }));
  await apps.execute(alice, agent, { action: "data", id: app.id, record: { action: "put", key: "note", version: 0, value: "Shared" } });
  for (const frame of windows) await see(frame.locator("pre")).toContainText("Shared", { timeout: 10000 });
  await apps.execute(alice, agent, { ...page, action: "update", id: app.id, version: app.version, html: "<h1>Revised</h1>" });
  for (const frame of windows) await see(frame.locator("h1")).toHaveText("Revised", { timeout: 10000 });
  expect(errors).toEqual([]);
});
