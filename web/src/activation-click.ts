import { record, post, recording } from "./telemetry";
import { interactionId } from "./roster-release";
import { desktopBridge } from "./api/recovery";

// The first mouse press can precede DOM focus, and its release can be much later.
// Keep one decision for the gesture, never replay it or move focus ourselves.
const safe = [
  ".mau-roster button.mau-roster-row[data-chat-key]",
  ".mau-roster button.mau-roster-thread[data-thread-row]",
  ".mau-roster input", ".room-message-search-field input",
  ".room-header-search-button", ".room-composer textarea",
].join(",");
function allowed(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(".mau-thread-archive,[disabled],[inert],[aria-disabled=true]")) return null;
  return target.closest(safe);
}

export function installActivationGuard() {
  const bridge = desktopBridge();
  if (!bridge || !(window as Window & { __mauFirstMouse?: boolean }).__mauFirstMouse) return;
  let until = 0, press: Element | null | undefined;
  const activate = () => { until = performance.now() + 250; };
  window.addEventListener("focus", activate);
  window.addEventListener("mau:first-mouse", activate);
  window.addEventListener("blur", () => { until = 0; press = undefined; });
  const guard = (event: MouseEvent) => {
    if (!event.isTrusted || event.button || (event.type === "click" && !event.detail)) return;
    const down = event.type === "pointerdown" || event.type === "mousedown";
    if (event.type === "pointerdown") press = undefined;
    if (down && press === undefined && (performance.now() <= until || !document.hasFocus())) {
      press = allowed(event.target);
      if (!press && recording) post("telemetryAck", {
        ix: interactionId(event), x: event.clientX, ts: Math.round(performance.timeOrigin + event.timeStamp),
      });
      until = 0;
      record("activation_click", { allowed: !!press, has_focus: document.hasFocus() });
    }
    if (press === undefined) return;
    const block = !press || press !== allowed(event.target);
    if (event.type === "click") press = undefined;
    if (block) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"] as const)
    window.addEventListener(type, guard, true);
  window.addEventListener("pointercancel", () => { press = undefined; });
  // A previous web build has no capture guard. Keep native click-through off until armed.
  bridge.postMessage({ action: "activationGuardReady" });
}
