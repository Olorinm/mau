import { afterEach, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { webkit, expect as see } from "@playwright/test";
import { partnersFixture } from "./fixtures/partners";

const webRoot = process.env.MAU_DIAGNOSTICS_DIST ?? fileURLToPath(new URL("../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it.skipIf(!existsSync(webRoot+"index.html") || !existsSync(webkit.executablePath()))(
  "repairs lost and reordered releases only on stable unobstructed roster navigation", async () => {
    const f = await partnersFixture(cleanup,{webRoot}), id = f.agent.id;
    f.respond(async () => "fixture");
    await f.say(id,"fixture");
    await f.turnOf(id);
    const thread = await f.mau.partners.open("@alice:example.test",id,"fixture","target");
    await f.turnOf(id,1);
    const browser = await webkit.launch();
    cleanup.push(() => browser.close());
    const errors: string[] = [];
    for (const scenario of ["missing","reordered","off","normal","drag","scroll","modal","move","disabled","modifier","archive"]) {
      const p = await browser.newPage({extraHTTPHeaders:f.edgeHeaders(),viewport:{width:1280,height:840}});
      p.on("pageerror",e=>errors.push(e.message));
      await p.addInitScript((enabled:boolean)=>{
        const w = window as any;
        w.__mauRecording = {boot:crypto.randomUUID(),enabled};
        w.calls = [];
        w.webkit = {messageHandlers:{mauNative:{postMessage:(v: any)=>w.calls.push(v)}}};
        w.opens = 0;
        document.addEventListener("click",e=>{
          if ((e.target as Element).closest(".mau-roster-thread")) w.opens++;
        },true);
      },scenario!=="off");
      await p.goto(f.base+"?agent="+id);
      const row = p.locator('[data-thread-row="'+thread.id+'"]');
      await see(row).toBeVisible();
      await row.hover();
      const box = (await (scenario==="archive"?p.locator(".mau-thread-archive").first():row).boundingBox())!;
      const x = box.x+box.width/2, y = box.y+box.height/2;
      await p.mouse.move(x,y);
      if (scenario==="reordered") await p.mouse.up();
      if (scenario==="modifier") await p.keyboard.down("Shift");
      await p.mouse.down();
      const query = (step="replay") => p.evaluate((step)=>{
        const w = window as any;
        const d = w.calls.find((v:any)=>v.action==="releaseDown" || v.releasePage);
        return d ? w.__mauRelease(d.releasePage ?? d.page,d.ix,step,d.x,d.y,Date.now()+300) : false;
      },step);
      if (scenario==="normal") await p.mouse.up();
      if (scenario==="drag") { await p.mouse.move(x+16,y); await p.mouse.move(x,y); }
      if (scenario==="scroll") await p.evaluate(()=>window.dispatchEvent(new WheelEvent("wheel",{deltaY:41})));
      if (scenario==="modal") await p.evaluate(()=>document.body.insertAdjacentHTML("beforeend",'<div role="menu"></div>'));
      if (scenario==="move") {
        await row.evaluate(b=>b.parentElement!.style.setProperty("transform","translateY(4px)","important"));
        expect((await row.boundingBox())!.y-box.y).toBeGreaterThanOrEqual(3);
      }
      if (scenario==="disabled") await row.evaluate(b=>(b as HTMLButtonElement).disabled=true);
      const eligible = ["missing","reordered","off"].includes(scenario);
      expect(await query(),scenario).toBe(eligible);
      expect(await query(),scenario).toBe(false);
      if (eligible) {
        if (scenario==="missing") await p.mouse.up();
        else {
          expect(await query("fallback")).toBe(true);
          expect(await query("fallback")).toBe(false);
          await p.mouse.up();
        }
        await see(row).toHaveAttribute("aria-current","true");
        expect(await p.evaluate(()=>(window as any).opens)).toBe(1);
        const rows = await p.evaluate(()=>(window as any).__mauTelemetry.snapshot());
        if (scenario==="off") {
          expect(rows).toEqual([]);
          expect(await p.evaluate(()=>(window as any).calls.some((c:any)=>c.action.startsWith("telemetry")))).toBe(false);
        } else {
          expect(rows.filter((r:any)=>r.ev==="recovery_open")).toHaveLength(1);
          if (scenario==="reordered") expect(rows.some((r:any)=>r.ev==="orphan_mouseup")).toBe(true);
        }
        await p.locator(".mau-roster-row[data-chat-key]").first().click();
        await see(row).not.toHaveAttribute("aria-current","true");
      } else if (scenario!=="normal") expect(await p.evaluate(()=>(window as any).opens)).toBe(0);
      await p.close();
    }
    expect(errors).toEqual([]);
  },90000);
