import { acknowledged, editable, interactionId, releaseOpened } from "./roster-release";
import { feature, flush, incident, ms, navigating, post, record, scrollRecord, revision, navigationVersion, type Fields } from "./telemetry";

const rosterButton = ".mau-roster-thread,.mau-roster-row:not(.mau-roster-seat .mau-roster-row)";
const selector = ".mau-roster button,.app-topbar button,.room-header button,.room-composer button,[role=menuitem],[role=option]";
const labels = ["mau-roster-thread","mau-roster-thread-name","mau-roster-row","mau-roster-item","mau-roster-threads",
  "mau-thread-archive","mau-roster-info","mau-roster","mau-roster-resizer","mau-header-button","mau-thread-children",
  "mau-thread-parent","room-header-search-button","room-composer","app-mark","app-switch-item","modal-overlay",
  "agent-modal-overlay","mau-apps-veil","room-message-stream","toast","af-scope"];
const tags = new Set("button span div p aside nav section article textarea input svg path body html i small header".split(" "));
function label(el: Element | null) {
  if (!el) return "none";
  const name = el.hasAttribute("data-base-ui-inert") ? "backdrop" : labels.find(c => el.classList.contains(c));
  return (tags.has(el.localName) ? el.localName : "other") + (name ? "." + name : "");
}
const identity = (e: Element | null) => e?.getAttribute("data-thread-row") ?? e?.getAttribute("data-chat-key") ?? e;
const q = (s: string) => document.querySelector(s);
function state() {
  return {
    selected: identity(q(".mau-roster [aria-current=true]")),
    page: q("[data-thread-page]")?.getAttribute("data-thread-page") ?? identity(q(".room-header [data-chat-key]")),
    revision, navigationVersion,
  };
}
type State = ReturnType<typeof state>;
type Press = {
  ix: number; time: number; x: number; y: number; scroll: number; start: State;
  target: Element; button: Element | null; roster: Element | null; rect?: DOMRect | undefined;
  data: Fields; clicked: boolean; opened: boolean; ended?: boolean; superseded?: boolean;
};
let current: Press | undefined, dispatching: Press | undefined;
let load = { streaming: 0, roster_rows: 0 };
export function rosterLoad(streaming: number, roster_rows: number) { load = { streaming, roster_rows }; }
export function rosterOpen(thread_events = 0, source: "roster" | "roster_search" = "roster") {
  releaseOpened();
  if (dispatching) {
    dispatching.opened = true;
    dispatching.data.thread_events = thread_events;
  }
  navigating(source, dispatching?.ix);
}
export function classify(d: Fields) {
  const reasons: string[] = [];
  if (!d.cancelled && !d.clicked && Number(d.move_px) <= 12 && d.scroll_delta_px === 0) reasons.push("press_without_click");
  if (d.clicked && !d.was_current && !d.superseded && (!d.open_called || !d.page_changed)) reasons.push("click_no_change");
  if (Number(d.paint_ms) > 150 || Number(d.input_delay_ms) > 80) reasons.push("slow_commit");
  return reasons;
}
const rectString = (r?: DOMRect) => r && [r.x,r.y,r.width,r.height].map(Math.round).join(",");
function scope(e: Element) {
  return e.closest(".mau-roster") ? "roster" : e.closest(".app-topbar") ? "rail" :
    e.closest(".room-header") ? "header" : e.closest("[role=menu],[role=listbox]") ? "menu" :
    e.closest(".room-composer") ? "composer" : e.closest(".room-message-stream") ? "stream" : "other";
}
// Only observe the activated control, never a transcript or the document.
function watchResponse(button: Element, p: Press, signal: AbortSignal) {
  if (p.data.was_current || button.closest(".room-message-stream") || button.matches("[data-id^='app:']")) return;
  let changed = false;
  const focus = document.activeElement;
  const observer = new MutationObserver(() => { changed = true; observer.disconnect(); });
  observer.observe(button, { attributes: true, attributeFilter: ["aria-expanded","aria-pressed","aria-current","disabled","data-state"], childList: true });
  const stop = () => observer.disconnect();
  signal.addEventListener("abort", stop, { once: true });
  setTimeout(() => {
    stop();
    signal.removeEventListener("abort", stop);
    if (signal.aborted || changed || p.superseded || !button.isConnected || revision !== p.start.revision ||
      (document.activeElement !== focus && document.activeElement !== button && document.activeElement !== document.body)) return;
    if (p.data.page_changed || p.data.selected_changed || document.hidden) return;
    incident("dead_click", p.data);
  }, 1500);
}
function monitorFrames(signal: AbortSignal) {
  let until = 0, frame = 0, last = 0, ix = 0;
  const tick = (now: number) => {
    frame = 0;
    if (!document.hidden && now - last > 100 && last < until) incident("ui_hitch", { ix, gap_ms: ms(now - last) });
    last = now;
    if (now < until && !document.hidden) frame = requestAnimationFrame(tick);
  };
  const observers: PerformanceObserver[] = [];
  if (typeof PerformanceObserver !== "undefined") for (const type of ["longtask", "event"]) {
    if (!PerformanceObserver.supportedEntryTypes?.includes(type)) continue;
    try {
      const observer = new PerformanceObserver(list => {
        for (const e of list.getEntries()) if (e.startTime >= until - 2000 && e.startTime < until && e.duration > 100 &&
          (type === "longtask" || ["click","pointerup","pointerdown"].includes(e.name)))
          record("ui_timing", { ix, kind: type, duration_ms: ms(e.duration) }, true);
      });
      observer.observe({ type });
      observers.push(observer);
    } catch { /* Optional on WebKit. */ }
  }
  const stop = () => { cancelAnimationFrame(frame); frame = until = 0; };
  document.addEventListener("visibilitychange", stop, { passive: true, signal });
  signal.addEventListener("abort", () => { stop(); observers.forEach(o => o.disconnect()); }, { once:true });
  return (id: number) => {
    ix = id;
    const now = performance.now();
    until = now + 2000;
    if (!frame) { last = now; frame = requestAnimationFrame(tick); }
  };
}

type ScrollState = { wheel: number; direction: number; changed: number; reported: number; outside: boolean };
let scrolling: WeakMap<HTMLElement, ScrollState> | undefined;
function scrollState(stream: HTMLElement) {
  let state = scrolling?.get(stream);
  if (!state && scrolling) {
    state = { wheel: -Infinity, direction: 0, changed: -Infinity, reported: -Infinity, outside: false };
    scrolling.set(stream, state);
  }
  return state;
}

// Called at the actual correction or scroll event. No frame sampling or extra measurements of message rows.
export function streamScroll(stream: HTMLElement, source: "commit" | "resize" | "scroll", from: number, to: number,
  end: number, atEnd: boolean, moved: number) {
  const state = scrollState(stream);
  if (!state) return;
  const time = performance.now(), delta = to - from, outside = to < 0 || to > end;
  const write = source !== "scroll" && delta !== 0;
  const reversal = Math.abs(delta) >= 1 && state.direction * delta < 0 && time - state.changed <= 500;
  const kind = outside && !state.outside ? "overscroll" :
    write && Math.abs(delta) >= 8 && time - state.wheel <= 150 ? "wheel_write" : reversal ? "reversal" : undefined;
  state.outside = outside;
  if (Math.abs(delta) >= 1) {
    state.direction = Math.sign(delta);
    state.changed = time;
  }
  if (!write && !kind) return;
  const fields = { source, from, to, end, client_height: stream.clientHeight, at_end: atEnd, moved };
  if (write) scrollRecord("scroll_write", fields);
  if (kind && time - state.reported >= 500) {
    state.reported = time;
    scrollRecord("scroll_anomaly", { ...fields, kind });
  }
}

export function install(signal: AbortSignal) {
  const opts = { passive: true, capture: true, signal };
  if (window.__mauRecording) {
    scrolling = new WeakMap();
    window.addEventListener("wheel", event => {
      const stream = event.target instanceof Element && event.target.closest<HTMLElement>(".room-message-stream");
      const state = stream && scrollState(stream);
      if (state) state.wheel = performance.now();
    }, opts);
    signal.addEventListener("abort", () => { scrolling = undefined; }, { once: true });
  }
  const frames = monitorFrames(signal);
  let composing = false, last: Press | undefined;
  const clicks: { x: number; y: number; t: number }[] = [];
  let band: DOMRect | undefined, layout = "", active = 0;
  const show = () => {
    const focused = document.hasFocus() && !document.hidden;
    if (focused === !!active) return;
    const now = performance.now();
    record("app_visibility", { focused, active_ms: active ? ms(now - active) : 0 });
    active = focused ? now : 0;
    if (!focused) flush();
  };
  const resize = () => {
    const roster = q(".mau-roster");
    band = roster?.getBoundingClientRect();
    const data = { width_bucket: Math.floor(innerWidth/200)*200, height_bucket: Math.floor(innerHeight/200)*200,
      roster_width: Math.round(band?.width ?? 0), mode: roster?.getAttribute("data-mode") ?? "away",
      dark: document.documentElement.dataset.theme === "dark", collapsed: !!q(".app-shell[data-collapsed]") };
    const key = Object.values(data).join(",");
    if (layout !== key) {
      layout = key;
      record("layout_change", data);
      post("telemetryBatch", { lines: "", left: band?.left ?? 0, right: band?.right ?? 0 });
    }
  };
  let timer = 0;
  const schedule = () => { clearTimeout(timer); timer = window.setTimeout(resize, 180); };
  window.addEventListener("resize", schedule, opts);
  window.addEventListener("mau:layout", schedule, opts);
  window.addEventListener("focus", show, { passive:true, signal });
  window.addEventListener("blur", show, { passive:true, signal });
  window.addEventListener("pagehide", flush, opts);
  document.addEventListener("visibilitychange", () => { show(); if (document.hidden) flush(); }, opts);
  window.addEventListener("compositionstart", () => { composing = true; }, opts);
  window.addEventListener("compositionend", () => { composing = false; }, opts);
  window.addEventListener("error", e => { if (e instanceof ErrorEvent) incident("js_error", { kind: "error" }); }, opts);
  window.addEventListener("unhandledrejection", () => incident("js_error", { kind: "rejection" }), opts);
  window.addEventListener("mau:surface-close", e => {
    const {action,used,menu_kind} = (e as CustomEvent).detail ?? {};
    if (["search_close","menu_close","context_menu_close","slash_menu_close"].includes(action))
      feature(action, { used: used === true, menu_kind: ["children","add","other"].includes(menu_kind) ? menu_kind : undefined });
  }, opts);
  signal.addEventListener("abort", () => { clearTimeout(timer); current = dispatching = undefined; }, {once:true});
  show();
  resize();

  function begin(e: MouseEvent, target: Element): Press {
    const ix = interactionId(e), now = performance.now();
    if (current) current.superseded = true;
    const button = target.closest(selector);
    const roster = target.closest(".mau-roster") ?? (band && e.clientX >= band.left && e.clientX < band.right ? q(".mau-roster") : null);
    const rect = (roster || button?.closest(".app-topbar")) && button ? button.getBoundingClientRect() : undefined;
    const start = roster || rect ? state() : { revision, navigationVersion, page:null, selected:null };
    return current = { ix, x:e.clientX, y:e.clientY, time:e.timeStamp, button, target, roster, rect, start,
      clicked:false, opened:false, scroll: roster?.scrollTop ?? 0,
      data: { ix, editable_focus:editable(), ...load, area:scope(target), target:label(button ?? target), down:label(target), has_focus:document.hasFocus(), composing,
        was_current: !!button?.hasAttribute("aria-current"), input_delay_ms: ms(now-e.timeStamp), thread_events: 0 } };
  }
  function finish(p: Press) {
    if (p.ended) return;
    p.ended = true;
    const d = p.data;
    const changed = () => {
      const s = state();
      return { selected_changed: s.selected !== p.start.selected, page_changed: s.page !== p.start.page || s.navigationVersion !== p.start.navigationVersion };
    };
    setTimeout(() => {
      if (signal.aborted) return;
      const snapshot = changed();
      Object.assign(d, { selected_changed_0: snapshot.selected_changed, page_changed_0: snapshot.page_changed, open_called:p.opened });
    }, 0);
    setTimeout(() => {
      if (signal.aborted) return;
      Object.assign(d, changed(), { clicked:p.clicked, open_called:p.opened, superseded: !!p.superseded });
      record("nav_click", d);
      for (const reason of classify(d)) incident(reason, d);
    }, 500);
  }
  let mouse = false;
  const raw = (e: MouseEvent) => ({
    event_ts:Math.round(performance.timeOrigin+e.timeStamp), button:e.button, buttons:e.buttons,
    trusted:e.isTrusted, editable_focus:editable(), target:label(e.target instanceof Element ? e.target : null),
  });
  window.addEventListener("mousedown", e => {
    if (e.button===0) {
      mouse = true;
      // A second mousedown without its own pointerdown must never inherit an old press.
      if (current && Math.abs(e.timeStamp-current.time)>2) { current.superseded = true; current = undefined; }
    }
    record("mousedown",raw(e),true);
  },opts);
  window.addEventListener("mouseup", e => {
    const orphan = !mouse && e.button===0;
    if (e.button===0) mouse = false;
    record("mouseup",raw(e),true);
    if (orphan) incident("orphan_mouseup",raw(e));
  },opts);
  window.addEventListener("pointermove", e => {
    if (e.pointerType==="mouse" && e.button!==-1) record("pointermove",raw(e),true);
  },opts);
  window.addEventListener("pointerdown", e => {
    if (!e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return;
    const p = begin(e, e.target);
    if (p.ix !== acknowledged) post("telemetryAck", { ix:p.ix, ts:Math.round(performance.timeOrigin+e.timeStamp), x:e.clientX, y:e.clientY });
    frames(p.ix);
    record("pointerdown", p.data, true);
  }, opts);
  window.addEventListener("pointercancel", () => {
    if (current) record("pointercancel", current.data, true);
    current = undefined;
  }, opts);
  window.addEventListener("pointerup", e => {
    const p = current;
    if (!p || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) {
      record("orphan_pointerup",raw(e),true);
      return;
    }
    const up = e.target.closest(selector);
    const row = p.button?.matches(rosterButton) || up?.matches(rosterButton);
    const layers = p.roster ? document.elementsFromPoint(e.clientX,e.clientY) : [];
    const covered = !row && p.target.hasAttribute("data-base-ui-inert") ? layers.find(el => el.matches(rosterButton)) : undefined;
    const thread = (p.button ?? up ?? covered)?.getAttribute("data-thread-row");
    if (thread && /^ps-[a-f0-9]{32}$/.test(thread)) p.data.thread = thread;
    const rail = !!p.button?.matches(".app-switch-item:not([data-id^=\'app:\'])");
    const r = p.rect, after = r && p.button?.getBoundingClientRect();
    Object.assign(p.data, {
      press_ms:ms(e.timeStamp-p.time), move_px:Math.round(Math.hypot(e.clientX-p.x,e.clientY-p.y)),
      scroll_delta_px: Math.round((p.roster?.scrollTop ?? 0)-p.scroll), down_connected:p.target.isConnected,
      up:label(e.target), down_rect:rectString(r), up_rect:rectString(after ?? (p.roster ? up?.getBoundingClientRect() : undefined)),
      moved: !!(r && after && (Math.abs(after.x-r.x)>=1 || Math.abs(after.y-r.y)>=1)),
      up_top_els: p.roster ? layers.slice(0,4).map(label).join(",") : undefined,
      cancelled: e.ctrlKey || e.metaKey || e.altKey || e.shiftKey,
    });
    record("pointerup", p.data, true);
    setTimeout(() => { if (current === p) current = undefined; }, 1600);
    if (row || rail || covered) finish(p);
  }, opts);
  window.addEventListener("click", e => {
    if (!(e.target instanceof Element)) return;
    const button = e.target.closest(selector);
    const p = !e.detail || !current ? begin(e,e.target) : current;
    const d = p.data, now = performance.now();
    const nav = !!button?.matches(rosterButton) || !!button?.matches(".app-switch-item:not([data-id^=\'app:\'])");
    p.clicked = !!button && button === p.button;
    d.click = label(e.target);
    record("click", d, true);
    if (e.detail) {
      if (clicks.some(c=>now-c.t>1000 || Math.hypot(e.clientX-c.x,e.clientY-c.y)>30)) clicks.length=0;
      clicks.push({x:e.clientX,y:e.clientY,t:now});
      if (clicks.length>=3) { clicks.length=0; incident("rage_click",d); }
    }
    if (!button || !p.clicked) return;
    dispatching = p;
    setTimeout(() => { if (dispatching === p) dispatching = undefined; }, 0);
    if (nav) {
      if (button.closest(".app-topbar")) { p.opened = true; navigating("other",p.ix); }
      if (button.matches(rosterButton) && identity(button)===identity(last?.button ?? null) && last && p.time-last.time<3000)
        incident("repeat_click",{ ...d, previous_ix:last.ix, previous_open:last.opened, previous_changed:last.data.page_changed,
          previous_paint_ms:last.data.paint_ms, previous_delay_ms:last.data.input_delay_ms });
      last = p;
      setTimeout(() => { if (last === p) last = undefined; }, 3000);
      finish(p);
      requestAnimationFrame(() => setTimeout(() => { if (!signal.aborted) d.paint_ms = ms(performance.now()-e.timeStamp); },0));
    }
    watchResponse(button,p,signal);
  },opts);
}
