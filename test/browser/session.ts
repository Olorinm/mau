import { afterAll } from "vitest";
import { chromium, webkit, expect, type Browser, type BrowserContextOptions } from "@playwright/test";

export const see = expect.configure({ timeout: 10_000 });
export const engine = process.env.MAU_BROWSER_ENGINE === "chromium" ? chromium : webkit;
export const theme = process.env.MAU_BROWSER_THEME === "dark" ? "dark" : "light";

// Vitest isolates modules per file. Only the browser process is shared, never cookies or a page.
let running: Promise<Browser> | undefined;
afterAll(async () => { await (await running)?.close(); });

export function session(cleanup: Array<() => unknown>) {
  async function newContext(options: BrowserContextOptions = {}) {
    const browser = await (running ??= engine.launch({ headless: true }));
    const context = await browser.newContext({ colorScheme: theme, ...options });
    context.setDefaultTimeout(10_000);
    context.setDefaultNavigationTimeout(30_000);
    cleanup.push(() => context.close());
    return context;
  }
  return { newContext, newPage: async (options?: BrowserContextOptions) => (await newContext(options)).newPage() };
}
