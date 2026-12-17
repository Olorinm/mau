import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { webkit, expect as see } from "@playwright/test";
import { partnersFixture } from "./fixtures/partners";

const webRoot = process.env.MAU_DIAGNOSTICS_DIST ?? fileURLToPath(new URL("../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it.skipIf(!existsSync(webRoot+"index.html") || !existsSync(webkit.executablePath()))(
  "records real WebKit clicks and a stationary context-menu miss, then stops without writing", async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(async () => "not-for-logs");
    await f.say(id, "private-content");
    await f.turnOf(id);
    const thread = await f.mau.partners.open("@alice:example.test", id, "secret-title", "target");
    await f.turnOf(id,1);
    const browser = await webkit.launch();
    cleanup.push(() => browser.close());
    const p = await browser.newPage({ extraHTTPHeaders:f.edgeHeaders(), viewport:{width:1280,height:840} });
    const errors: string[] = [];
    p.on("pageerror",e=>errors.push(e.message));
    await p.addInitScript(() => {
      const w = window as any;
      w.__mauRecording = {boot:crypto.randomUUID(),enabled:true};
      w.batches = [];
      w.webkit = {messageHandlers:{mauNative:{postMessage:(v: any) => { if (v.action.startsWith("telemetry")) w.batches.push(v); }}}};
    });
    await p.goto(f.base+"?agent="+id);
    const rows = () => p.evaluate(() => (window as any).__mauTelemetry.snapshot() as any[]);
    const row = p.locator('[data-thread-row="'+thread.id+'"]');
    await see(row).toBeVisible();
    const box = (await row.boundingBox())!, x = box.x+70, y = box.y+box.height/2;
    const click = () => p.mouse.click(x,y,{delay:35});
    await p.locator("article.from-user").first().click({button:"right"});
    await see(p.locator("[role=menu]")).toBeVisible();
    await click();
    await expect.poll(async()=> (await rows()).find(r=>r.ev==="press_without_click")).toMatchObject({clicked:false,has_focus:true,down:"div.backdrop"});
    await see(row).not.toHaveAttribute("aria-current","true");
    // Simulate a listener consuming the native click before React sees it.
    await row.evaluate(el => el.addEventListener("click", event => event.stopPropagation(), { once: true }));
    await click();
    await expect.poll(async()=> (await rows()).find(r=>r.ev==="click_no_change")).toMatchObject({open_called:false,page_changed:false});
    await expect.poll(async()=> (await rows()).some(r=>r.ev==="dead_click")).toBe(true);
    await click();
    await see(row).toHaveAttribute("aria-current","true");
    await expect.poll(async()=> (await rows()).find(r=>r.ev==="nav_click" && r.clicked && r.open_called)).toMatchObject({
      open_called:true,page_changed:true,selected_changed:true,was_current:false,moved:false,down_connected:true,
    });
    expect((await rows()).some(r=>r.ev==="nav_switch" && r.dest==="thread" && r.source==="roster")).toBe(true);
    for(let i=0;i<3;i++) await click();
    await expect.poll(async()=> (await rows()).some(r=>r.ev==="rage_click")).toBe(true);
    expect((await rows()).some(r=>r.ev==="repeat_click" && r.previous_open)).toBe(true);
    await p.locator(".opengrove-question").fill("private-draft");
    await p.locator(".opengrove-question").press("Enter");
    await expect.poll(async()=> (await rows()).find(r=>r.ev==="msg_send")).toMatchObject({len_bucket:"1-20",chat_kind:"thread"});
    const messages = await p.evaluate(() => {
      const w = window as any;
      const signal = (enabled:boolean) => dispatchEvent(new CustomEvent("mau:recording", {detail:{boot:w.__mauRecording.boot,enabled,incident:crypto.randomUUID()}}));
      signal(true);
      signal(false);
      return w.batches;
    });
    const events = messages.filter((m:any)=>m.lines).flatMap((m:any)=>m.lines.split("\n").map((s:string)=>JSON.parse(s)));
    expect(events.some((r:any)=>r.ctx && r.incident && r.ev==="pointerdown")).toBe(true);
    expect(events.every((r:any)=>r.v===1 && r.src==="web" && r.page && r.build && r.seq && r.boot)).toBe(true);
    expect(JSON.stringify(messages)).not.toMatch(/private-content|secret-title|not-for-logs|private-draft|alice:|token=/);
    expect(messages.some((m:any)=>m.action==="telemetryAck")).toBe(true);
    await click();
    await p.waitForTimeout(600);
    expect(await rows()).toEqual([]);
    expect(await p.evaluate(()=>(window as any).batches.length)).toBe(messages.length);
    expect(errors).toEqual([]);
  },45000);
