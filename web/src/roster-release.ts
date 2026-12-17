// Keep the press handshake alive even when recording is disabled. No text, row IDs
// or selectors cross the native bridge. Only the native shell initiates recovery.
import { post, record, recording } from "./telemetry";

const ordinary = ".mau-roster button.mau-roster-thread[data-thread-row],.mau-roster button.mau-roster-row[data-chat-key^=\"agent:\"]:not(.mau-roster-seat *)";
const excluded = ".mau-thread-archive,.mau-roster-info,.mau-roster-resizer,[inert],[aria-disabled=true],[data-base-ui-inert]";
const overlay = '[role=menu],[role=listbox],[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open],.modal-overlay,.agent-modal-overlay,.mau-apps-veil,[data-base-ui-inert]';
const key = (button: HTMLElement) => button.dataset.threadRow ?? button.dataset.chatKey;
export const editable = () => {
  const active = document.activeElement;
  return active instanceof HTMLElement && (active.matches("textarea,input") || active.isContentEditable);
};
let serial = 0;
// Share the down ACK with the recorder when present. End always travels independently.
export let acknowledged = 0;
const ids = new WeakMap<Event,number>();
export function interactionId(e: Event) {
  let id = ids.get(e);
  if (!id) { id = ++serial; ids.set(e,id); }
  return id;
}
type Step = "replay" | "fallback";
type Press = {
  ix:number; button:HTMLButtonElement; id:string; x:number; y:number; rect:DOMRect;
  roster:Element; scroll:number; time:number; pointer:number; selected:Element|null;
  replay:boolean; fallback:boolean; opened:boolean;
};
let delivering: Press | undefined;
export function releaseOpened() {
  if (!delivering || delivering.opened) return;
  delivering.opened = true;
  record("recovery_open", { ix:delivering.ix, step:delivering.fallback ? "fallback" : "replay" });
}

declare global {
  interface Window {
    __mauRelease?: (page:string, ix:number, step:Step, x:number, y:number, deadline:number) => boolean;
  }
}
export function installRelease() {
  const boot = window.__mauRecording?.boot;
  const bridge = (window as Window & {webkit?:{messageHandlers?:{mauNative?:{postMessage(v:object):void}}}}).webkit?.messageHandlers?.mauNative;
  if (!boot || !bridge) return;
  const page = crypto.randomUUID();
  const send = (action:string,ix:number,fields:object={}) => {
    try { bridge.postMessage({action,boot,page,ix,...fields}); } catch { /* detached */ }
  };
  let pending: Press | undefined, released: Press | undefined, duplicate: Press | undefined;
  let timer = 0;
  const cancel = () => {
    if (pending) send("releaseEnd",pending.ix);
    pending = released = undefined;
    clearTimeout(timer);
  };
  const reset = () => { cancel(); duplicate = undefined; };
  const selected = () => document.querySelector(".mau-roster [aria-current=true]");
  const blocked = () => !document.hasFocus() || document.hidden || !!document.querySelector(overlay);
  const hit = (x:number,y:number,button:HTMLElement) => {
    const el = document.elementFromPoint(x,y);
    return !!el && !el.closest(excluded) && button.contains(el);
  };
  const capture = { capture:true, passive:true };
  window.addEventListener("pointerdown", e => {
    reset();
    if (!e.isTrusted || !e.isPrimary || e.button || e.pointerType !== "mouse" || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey ||
        !(e.target instanceof Element)) return;
    const button = e.target.closest<HTMLButtonElement>(ordinary);
    if (!button || button.disabled || e.target.closest(excluded) || blocked()) return;
    const id = key(button), roster = button.closest(".mau-roster");
    if (!id || !roster) return;
    const ix = interactionId(e);
    pending = {ix,button,id,roster,scroll:roster.scrollTop,selected:selected(),rect:button.getBoundingClientRect(),
      x:e.clientX,y:e.clientY,time:e.timeStamp,pointer:e.pointerId,replay:false,fallback:false,opened:false};
    const fields = {x:e.clientX,y:e.clientY,ts:Math.round(performance.timeOrigin+e.timeStamp),editable_focus:editable()};
    if (recording) {
      acknowledged = ix;
      post("telemetryAck",{...fields,ix,releasePage:page});
    } else send("releaseDown",ix,fields);
    timer = window.setTimeout(cancel,1600);
  },capture);
  window.addEventListener("mousedown", e => {
    // WebKit may turn the next pointerdown into pointermove after a lost up.
    duplicate = undefined;
    if (pending && (e.button || Math.abs(e.timeStamp-pending.time)>2 || !pending.button.contains(e.target as Node))) cancel();
  },capture);
  window.addEventListener("pointerup", e => {
    const p = pending;
    if (!p || !e.isTrusted || e.pointerId !== p.pointer || e.button) return;
    cancel();
    if (p.replay) {
      released = p;
      setTimeout(() => { if (released === p) released = undefined; },500);
    }
  },capture);
  window.addEventListener("pointermove", e => {
    if (pending && (e.button !== -1 || (e.buttons && Math.hypot(e.clientX-pending.x,e.clientY-pending.y)>=8))) cancel();
  },capture);
  for (const type of ["pointercancel","dragstart","blur","pagehide","keydown","contextmenu","wheel","scroll"])
    window.addEventListener(type,cancel,{capture:type!=="blur",passive:true});
  window.addEventListener("click", e => {
    const target = e.target as Node;
    if (duplicate && e.isTrusted && e.detail && duplicate.button.contains(target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const p = pending ?? released;
    cancel();
    if (!p?.replay || !p.button.contains(target)) return;
    delivering = duplicate = p;
    setTimeout(() => { if (delivering === p) delivering = undefined; });
    setTimeout(() => { if (duplicate === p) duplicate = undefined; },700);
  },true);
  window.__mauRelease = (token,ix,step,x,y,deadline) => {
    const p = pending;
    if (token !== page || !p || p.ix !== ix || p.opened || Date.now()>deadline || blocked() ||
        !p.button.isConnected || p.button.disabled || !p.button.matches(ordinary) || key(p.button)!==p.id ||
        p.roster.scrollTop !== p.scroll || selected()!==p.selected || Math.hypot(p.x-x,p.y-y)>=8 ||
        !hit(p.x,p.y,p.button) || !hit(x,y,p.button)) return false;
    const r = p.button.getBoundingClientRect();
    if (Math.hypot(p.rect.x-r.x,p.rect.y-r.y)>=2 || Math.abs(p.rect.height-r.height)>=2 || Math.abs(p.rect.width-r.width)>=2) return false;
    if (step==="replay" && !p.replay) return p.replay = true;
    if (step!=="fallback" || !p.replay || p.fallback) return false;
    p.fallback = true;
    p.button.click();
    return true;
  };
}
