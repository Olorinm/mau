import { see, session } from "./session.js";
import { code, mailbox, transport } from "../fixtures/mail.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { localConnectors } from "../../src/local-connectors.js";
import { type MailTransport } from "@olorinm/agent-connectors";
import { alice, mauFixture } from "../fixtures/mau.js";

const embeddedService = async (owner:string, directory:string, transport:MailTransport) =>
  (await localConnectors({},owner,directory,transport))!;
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function temporary() {
  const folder = mkdtempSync(join(tmpdir(), "mau-mail-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
it("manages a unified mailbox list and partner switches from real local settings", async () => {
  const io = transport(), mail = await embeddedService(alice, temporary(), io);
  const f = await mauFixture(cleanup, { embedded:mail, webRoot }, { edgeIdentity: undefined });
  await f.service.create(alice,"second");
  const browser = session(cleanup);
  const page = await browser.newPage({ locale:"zh-CN", reducedMotion:"reduce" });
  const errors:string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", message => {
    if (message.type() === "error") errors.push(message.location().url + " " + message.text());
  });
  await page.addInitScript(() => sessionStorage.setItem("mau.localToken", "alice"));
  await page.goto(f.base);
  await page.getByRole("button", { name:"我", exact:true }).click({timeout:5000});
  const settings = page.getByRole("dialog", {name:"设置"});
  const button = (name: string) => settings.getByRole("button", { name, exact:true });
  await button("连接器").click();
  const provider = "邮箱（IMAP）";
  for (const [email,partner] of [[mailbox("one", "gmail.com"),"helper"],[mailbox("two", "gmail.com"),"second"],
    [mailbox("three", "163.com"),"helper"],[mailbox("four", "qq.com"),"helper"]]) {
    await button(provider!).click();
    await button("添加邮箱").click();
    const form = page.getByRole("dialog",{name:"添加邮箱"});
    await form.getByLabel("邮箱地址").fill(email!);
    const password = form.locator('input[type="password"]');
    if (email === mailbox("one", "gmail.com")) {
      // Chromium logs the intentionally rejected password as one HTTP error.
      expect(errors).toEqual([]);
      const rejected = page.waitForResponse(r => r.url().endsWith("/mailboxes") && r.request().method() === "POST");
      await password.fill("bad0".repeat(4));
      await form.getByRole("button",{name:"验证并保存"}).click();
      await see(form.getByRole("alert")).toBeVisible();
      await see(password).toHaveValue("");
      expect((await rejected).status()).toBe(400);
      expect(errors.splice(0)).toEqual([expect.stringMatching(/\/mailboxes Failed to load resource: .*400/)]);
    }
    await password.fill(code);
    await form.getByRole("button",{name:"验证并保存"}).click();
    const toggle = settings.getByRole("switch",{name:partner, exact:true});
    await see(toggle).not.toBeChecked();
    await toggle.click();
    await see(toggle).toBeChecked();
    await see(settings.getByRole("combobox",{name:"发送或回复邮件"})).toHaveText(/请求/);
    await button(provider!).click();
    await see(button(email!)).toBeVisible();
    await see(button(email!)).not.toContainText(partner!);
    await button("所有连接器").click();
  }
  await button("邮箱（IMAP）").click();
  await button(mailbox("one", "gmail.com")).click();
  await see(settings.getByRole("switch",{name:"second"})).not.toBeChecked();
  await button("断开并移除邮箱").click();
  await page.getByRole("dialog",{name:"移除此邮箱？"}).getByRole("button",{name:"移除",exact:true}).click();
  await see(button(mailbox("two", "gmail.com"))).toBeVisible();
  await see(button(mailbox("one", "gmail.com"))).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(io.send).not.toHaveBeenCalled();
});
