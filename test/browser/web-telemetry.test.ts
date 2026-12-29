import { see, session } from "./session.js";
import { afterEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { partnersFixture } from "../fixtures/partners";

const webRoot = process.env.MAU_DIAGNOSTICS_DIST ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it(
  "records real WebKit clicks and a stationary context-menu miss, then stops without writing", async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(async () => "not-for-logs");
    await f.say(id, "private-content");
    await f.turnOf(id);
    const thread = await f.mau.partners.open("@alice:example.test", id, "secret-title", "target");
    await f.turnOf(id,1);
    const browser = session(cleanup);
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
    await expect.poll(() => p.evaluate(([x, y]) => document.elementFromPoint(x, y)?.hasAttribute("data-base-ui-inert"), [x, y] as const)).toBe(true);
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
    // Keep the three real clicks inside the one-second diagnostics window even on a busy runner.
    await p.clock.install();
    await p.clock.pauseAt(new Date(await p.evaluate(() => Date.now()) + 5_000));
    await p.mouse.click(x, y, { clickCount: 3 });
    await p.clock.resume();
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
    await p.clock.runFor(600);
    expect(await rows()).toEqual([]);
    expect(await p.evaluate(()=>(window as any).batches.length)).toBe(messages.length);
    expect(errors).toEqual([]);
  });

it(
  "lets activation reach navigation and text, suppressing dangerous gestures through mouseup", async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(async () => "answer");
    await f.say(id, "test");
    await f.turnOf(id);
    const thread = await f.mau.partners.open("@alice:example.test", id, "visible", "thread");
    await f.turnOf(id, 1);
    const browser = session(cleanup);
    const page = await browser.newPage({ extraHTTPHeaders: f.edgeHeaders(), reducedMotion: "reduce" });
    await page.addInitScript(() => {
      Object.assign(window, { __mauFirstMouse: true, __mauRecording: { boot: crypto.randomUUID(), enabled: true },
        webkit: { messageHandlers: { mauNative: { postMessage() {} } } } });
    });
    await page.goto(f.base + "?agent=" + id);
    const row = page.locator('[data-thread-row="' + thread.id + '"]');
    await see(row).toBeVisible();
    async function activate(selector: string, delay = 30) {
      const el = page.locator(selector).first();
      await el.scrollIntoViewIfNeeded();
      const box = (await el.boundingBox())!;
      await page.evaluate(() => window.dispatchEvent(new Event("mau:first-mouse")));
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay });
    }
    await activate(".mau-thread-archive", 350);
    await see(row).toBeVisible();
    await activate("[data-thread-row]");
    await see(row).toHaveAttribute("aria-current", "true");
    await activate(".room-composer textarea");
    const input = page.locator(".room-composer textarea");
    await see(input).toBeFocused();
    await input.fill("do not send");
    await activate(".opengrove-composer-footer-right button:last-child");
    await see(input).toHaveValue("do not send");
    const decisions = await page.evaluate(() => (window as any).__mauTelemetry.snapshot()
      .filter((r: any) => r.ev === "activation_click").map((r: any) => r.allowed));
    expect(decisions).toEqual([false, true, true, false]);
    await input.press("Enter");
    await see(input).toHaveValue("");
  });

it(
  "mounts a DM tail on return, then restores older searchable rows without changing the bottom anchor", async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(async () => "a completed reply");
    // Build nine ordered exchanges. A burst of sends can all precede the first reply,
    // moving the search target into the top pagination area instead of the older transcript.
    for (let i = 0; i < 9; i++) {
      await f.say(id, "check message " + i);
      await f.until(async () => (await f.answers(id)).length === i + 1, "DM reply " + i);
    }
    const thread = await f.mau.partners.open("@alice:example.test", id, "open thread", "test");
    await f.turnOf(id, 9);
    const browser = session(cleanup);
    const page = await browser.newPage({ extraHTTPHeaders: f.edgeHeaders(), reducedMotion: "reduce" });
    await page.addInitScript(() => {
      Object.assign(window, { __mauRecording: { boot: crypto.randomUUID(), enabled: true },
        webkit: { messageHandlers: { mauNative: { postMessage() {} } } } });
    });
    await page.goto(f.base + "?agent=" + id);
    const latest = page.getByText("check message 8", { exact: true });
    await see(latest).toBeInViewport();
    await page.locator('[data-thread-row="' + thread.id + '"]').click();
    await see(page.locator("[data-thread-page]")).toBeVisible();
    const start = await page.evaluate(() => (window as any).__mauTelemetry.snapshot().at(-1).seq);
    await page.locator('.mau-roster-row[data-chat-key="agent:' + id + '"]').click();
    await see(page.getByText("check message 2", { exact: true })).toHaveCount(1);
    await see(latest).toBeInViewport();
    const stages = await page.evaluate(min => (window as any).__mauTelemetry.snapshot()
      .filter((r: any) => r.seq > min && r.ev === "chat_render" && r.chat_kind === "dm"), start);
    expect(stages[0]).toMatchObject({ preview: true, message_count: 12 });
    expect(stages.at(-1)).toMatchObject({ preview: false });
    expect(stages.at(-1).message_count).toBeGreaterThan(12);
    // Locate an older message after the preview has expanded and the DM layout is stable.
    await latest.evaluate(async el => {
      await document.fonts.ready;
      const stream = el.closest(".room-chat-stream")!;
      let height = -1;
      while (height !== stream.scrollHeight) {
        height = stream.scrollHeight;
        await new Promise(requestAnimationFrame);
      }
    });
    await see(page.getByText("check message 2", { exact: true })).not.toBeInViewport();
    await page.locator(".room-header-search-button").click();
    await page.locator(".room-message-search-field input").fill("check message 2");
    const result = page.locator(".room-message-search-results button").filter({ hasText: "check message 2" });
    await see(result).toHaveCount(1);
    await result.click();
    await see(page.locator(".room-message-search-popover")).toBeHidden();
    await see(page.getByText("check message 2", { exact: true })).toBeInViewport();
  });

it(
  "records scroll corrections outside click history only while local diagnostics are enabled", async () => {
    const f = await partnersFixture(cleanup, { webRoot }), id = f.agent.id;
    f.respond(() => "private-reply");
    await f.say(id, "private-line\n".repeat(70));
    await f.turnOf(id);
    const browser = session(cleanup);
    const p = await browser.newPage({ extraHTTPHeaders:f.edgeHeaders(), reducedMotion:"reduce", viewport:{width:1280,height:840} });
    await p.addInitScript(() => {
      const w = window as any;
      w.__mauRecording = {boot:crypto.randomUUID(), enabled:true};
      w.samples = [];
      w.webkit = {messageHandlers:{mauNative:{postMessage:(v:any) => {
        if (v.lines) w.samples.push(...v.lines.split("\n").map((s:string) => JSON.parse(s)));
      }}}};
    });
    await p.goto(f.base+"?agent="+id);
    const stream = p.locator(".room-message-stream");
    await see(stream.getByText("private-reply", { exact: true })).toBeInViewport();
    await p.evaluate(() => document.fonts.ready.then(() => undefined));
    await expect.poll(() => stream.evaluate(s => s.scrollTop)).toBeGreaterThan(100);
    const samples = await stream.evaluate(async s => {
      const w = window as any;
      // Start after the initial layout. Only a correction caused by this growth counts.
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      await frame();
      dispatchEvent(new Event("pagehide"));
      const start = w.samples.length;
      const grow = async (height:number) => {
        const before = s.scrollTop;
        s.dispatchEvent(new WheelEvent("wheel", {deltaY:1, bubbles:true}));
        s.querySelector<HTMLElement>(".from-user")!.style.paddingBottom = height + "px";
        // WebKit can deliver the ResizeObserver callback after the next paint.
        const deadline = performance.now() + 3000;
        while (s.scrollTop <= before || s.scrollTop < s.scrollHeight - s.clientHeight - 1) {
          if (performance.now() > deadline) throw Error("Chat did not follow the growing message");
          await frame();
        }
        dispatchEvent(new Event("pagehide"));
      };
      await grow(80);
      const history = w.__mauTelemetry.snapshot();
      const count = w.samples.length;
      dispatchEvent(new CustomEvent("mau:recording", {detail:{boot:w.__mauRecording.boot, enabled:false}}));
      await grow(160);
      return { history, start, count, rows:w.samples };
    });
    expect(samples.rows.length).toBe(samples.count);
    expect(samples.history.some((r:any) => r.ev.startsWith("scroll_"))).toBe(false);
    const corrections = samples.rows.slice(samples.start);
    const writes = corrections.filter((r:any) => r.ev === "scroll_write");
    expect(writes.some((r:any) => r.source === "resize" && r.to === r.end && r.client_height > 0 && r.at_end && r.to > r.from)).toBe(true);
    expect(corrections.some((r:any) => r.ev === "scroll_anomaly" && r.kind === "wheel_write")).toBe(true);
    expect(JSON.stringify(samples.rows)).not.toContain("private-");
  });
