import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";

/**
 * The seam between the list of conversations and the conversation. The list is as wide as the pointer holds it, all
 * the way down: its words fade as it gets too narrow for them, it turns into a strip of avatars, and it thins out to
 * nothing. Letting go settles it on the nearest of three: a list, the strip, or away behind the avatar in the
 * conversation's header, which brings it back.
 */
export type RosterMode = "full" | "strip" | "away";
export const ROSTER_MIN = 260, ROSTER_MAX = 460, ROSTER_DEFAULT = 340, ROSTER_STRIP = 72;
/** Below this the rows are drawn as avatars; let go below `LEAVE_AT` and the list goes away. */
const STRIP_AT = 150, LEAVE_AT = 40;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const read = <T,>(key: string, parse: (raw: string | null) => T, fallback: T): T => {
  try { return parse(localStorage.getItem(key)); } catch { return fallback; }
};
const still = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The Mau mark watches the seam: its eyes follow a drag, and it blinks when the list changes what it is. */
function catLook(amount: number) {
  document.documentElement.style.setProperty("--mau-cat-look", String(clamp(amount, -1, 1)));
}
function catReact(kind: "blink") {
  const root = document.documentElement;
  root.removeAttribute("data-mau-cat");
  void root.offsetWidth;
  root.setAttribute("data-mau-cat", kind);
  setTimeout(() => { if (root.getAttribute("data-mau-cat") === kind) root.removeAttribute("data-mau-cat"); }, 720);
}

export function useRosterSeam(canLeave: boolean) {
  const [width, setWidth] = useState(() => read("mau.rosterWidth", (raw) => { const saved = Number(raw); return saved >= ROSTER_MIN && saved <= ROSTER_MAX ? saved : ROSTER_DEFAULT; }, ROSTER_DEFAULT));
  const [mode, setMode] = useState<RosterMode>(() => read("mau.rosterMode", (raw) => raw === "strip" || raw === "away" || raw === "full" ? raw
    : localStorage.getItem("mau.rosterCollapsed") === "1" ? "away" : "full", "full"));
  /** The width the pointer holds the list at, while it does. */
  const [held, setHeld] = useState<number | null>(null);
  const [pointerY, setPointerY] = useState<number | null>(null);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    try { localStorage.setItem("mau.rosterWidth", String(width)); localStorage.setItem("mau.rosterMode", mode); } catch { /* kept for this page only */ }
  }, [width, mode]);
  const settled: RosterMode = mode === "away" && !canLeave ? "full" : mode;
  const drawn = held ?? (settled === "away" ? 0 : settled === "strip" ? ROSTER_STRIP : width);
  /** What the rows are drawn as. A held list is whatever its width makes it. */
  const shown: RosterMode = held === null ? settled : held < STRIP_AT ? "strip" : "full";
  const lastShown = useRef(shown);
  useEffect(() => {
    if (held !== null && lastShown.current !== shown) catReact("blink");
    lastShown.current = shown;
  }, [shown, held]);
  /** Where letting go now would settle the list. */
  const landing: RosterMode | null = held === null ? null
    : held < LEAVE_AT && canLeave ? "away" : held < (ROSTER_STRIP + ROSTER_MIN) / 2 ? "strip" : "full";

  const leave = () => {
    const frame = stage.current, roster = frame?.querySelector<HTMLElement>(".mau-roster");
    const from = roster?.getBoundingClientRect();
    // A copy of the list as it stands flies to where it is kept; the list itself closes at once underneath it, so
    // the copy lands where the header's avatar has come to rest, not where it was.
    const ghost = frame && roster && from && from.width > 4 && !still() ? roster.cloneNode(true) as HTMLElement : null;
    flushSync(() => { setHeld(null); setMode("away"); });
    catReact("blink");
    const target = frame?.querySelector(".mau-chat-title > :first-child");
    const to = target?.getBoundingClientRect();
    if (!ghost || !frame || !from || !target || !to?.width) return;
    const base = frame.getBoundingClientRect();
    ghost.classList.add("mau-roster-ghost");
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    Object.assign(ghost.style, { left: `${from.left - base.left}px`, top: `${from.top - base.top}px`, width: `${from.width}px`, height: `${from.height}px` });
    frame.append(ghost);
    const dx = to.left + to.width / 2 - (from.left + from.width / 2), dy = to.top + to.height / 2 - (from.top + from.height / 2);
    ghost.animate([
      { transform: "none", opacity: 0.9, borderRadius: getComputedStyle(ghost).borderRadius },
      { transform: `translate(${dx}px, ${dy}px) scale(${Math.min(1, to.width / from.width)}, ${Math.min(1, to.height / from.height)})`, opacity: 0.2, borderRadius: "50%" },
    ], { duration: 170, easing: "cubic-bezier(0.4, 0, 0.9, 0.6)", fill: "forwards" }).finished.catch(() => undefined).then(() => {
      ghost.remove();
      target.animate([{ scale: "1" }, { scale: "1.12" }, { scale: "1" }], { duration: 220, easing: "ease-out" });
    });
  };
  const comeBack = () => { setMode("full"); catReact("blink"); };
  const end = () => {
    const at = held;
    drag.current = null; setPointerY(null); catLook(0);
    if (at === null) return;
    if (landing === "away") { leave(); return; }
    setHeld(null);
    if (landing === "strip") setMode("strip");
    else { setWidth(clamp(at, ROSTER_MIN, ROSTER_MAX)); setMode("full"); }
  };
  const y = (event: PointerEvent<HTMLElement>) => event.clientY - event.currentTarget.getBoundingClientRect().top;
  const seam = {
    "data-dragging": held !== null ? "true" : undefined,
    onDoubleClick: () => { setWidth(ROSTER_DEFAULT); setMode("full"); },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const left = event.key === "ArrowLeft";
      if (settled === "strip") { if (!left) setMode("full"); else if (canLeave) leave(); return; }
      if (left && width <= ROSTER_MIN) { setMode("strip"); catReact("blink"); return; }
      setWidth((current) => clamp(current + (left ? -16 : 16), ROSTER_MIN, ROSTER_MAX));
    },
    onPointerEnter: (event: PointerEvent<HTMLElement>) => setPointerY(y(event)),
    onPointerLeave: () => { if (!drag.current) setPointerY(null); },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      // Without this a drag that starts over selected text becomes the browser's own drag, which cancels the pointer.
      event.preventDefault();
      getSelection()?.removeAllRanges();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { startX: event.clientX, startWidth: drawn };
      setPointerY(y(event));
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      setPointerY(y(event));
      const from = drag.current;
      if (!from) return;
      const moved = event.clientX - from.startX;
      // A press that does not move is not a drag: the list stays as it is.
      if (held === null && Math.abs(moved) < 2) return;
      catLook(moved / 140);
      setHeld(clamp(Math.round(from.startWidth + moved), 0, ROSTER_MAX));
    },
    onPointerUp: end,
    onPointerCancel: end,
  };
  /** 0 where the words have room, 1 where the rows become avatars: the words fade over that stretch. */
  const squeeze = shown === "full" ? clamp((ROSTER_MIN - drawn) / (ROSTER_MIN - STRIP_AT), 0, 1) : 0;
  /** Under the strip's own width the avatars thin out with it. */
  const thin = shown === "strip" ? clamp(1 - drawn / ROSTER_STRIP, 0, 1) : 0;
  return { stage, mode: shown, width, drawn, squeeze, thin, landing, dragging: held !== null, pointerY, seam, leave, comeBack };
}
