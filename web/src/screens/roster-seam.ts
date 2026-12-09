import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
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

function landing(width: number, canLeave: boolean): RosterMode {
  if (width < LEAVE_AT && canLeave) return "away";
  return width < (ROSTER_STRIP + ROSTER_MIN) / 2 ? "strip" : "full";
}

/** Pointer samples stay local to the separator. A mode change is the only drag preview the page renders. */
interface RosterDrag {
  pointerId: number;
  startX: number;
  startWidth: number;
  moved: number | null;
  gripY: number;
  shown: RosterMode;
  frame: number | null;
  roster: HTMLElement;
  badge: HTMLSpanElement;
  eyes: SVGElement | null;
}

function blink(eyes = document.querySelector<SVGElement>(".mau-mark-eyes")) {
  if (!eyes || still()) return;
  eyes.animate([
    { scale: "1 1" }, { scale: "1 0.08", offset: 0.45 }, { scale: "1 0.08", offset: 0.55 }, { scale: "1 1" },
  ], { duration: 380, easing: "ease-in-out" });
}

function draggedWidth(drag: RosterDrag, moved: number) {
  return clamp(Math.round(drag.startWidth + moved), 0, ROSTER_MAX);
}

export function useRosterSeam(canLeave: boolean, zh: boolean) {
  const [width, setWidth] = useState(() => read("mau.rosterWidth", (raw) => { const saved = Number(raw); return saved >= ROSTER_MIN && saved <= ROSTER_MAX ? saved : ROSTER_DEFAULT; }, ROSTER_DEFAULT));
  const [mode, setMode] = useState<RosterMode>(() => read("mau.rosterMode", (raw) => raw === "strip" || raw === "away" || raw === "full" ? raw
    : localStorage.getItem("mau.rosterCollapsed") === "1" ? "away" : "full", "full"));
  const [preview, setPreview] = useState<RosterMode | null>(null);
  const drag = useRef<RosterDrag | null>(null);
  const top = useRef(0);
  const badge = useRef<HTMLSpanElement | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    try { localStorage.setItem("mau.rosterWidth", String(width)); localStorage.setItem("mau.rosterMode", mode); } catch { /* kept for this page only */ }
  }, [width, mode]);
  const settled: RosterMode = mode === "away" && !canLeave ? "full" : mode;
  const drawn = settled === "away" ? 0 : settled === "strip" ? ROSTER_STRIP : width;
  const clearDrag = useCallback(() => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    if (current.frame !== null) cancelAnimationFrame(current.frame);
    delete current.roster.dataset.dragging;
    current.roster.style.removeProperty("width");
    current.roster.style.removeProperty("--mau-roster-squeeze");
    current.roster.style.removeProperty("--mau-roster-thin");
    current.eyes?.style.removeProperty("--mau-cat-look");
    setPreview(null);
  }, []);
  // The separator can disappear mid-drag when the window changes to the narrow layout.
  const bindSeam = useCallback((node: HTMLDivElement | null) => node ? clearDrag : undefined, [clearDrag]);

  const leave = () => {
    const frame = stage.current, roster = frame?.querySelector<HTMLElement>(".mau-roster");
    const from = roster?.getBoundingClientRect();
    // A copy of the list as it stands flies to where it is kept; the list itself closes at once underneath it, so
    // the copy lands where the header's avatar has come to rest, not where it was.
    const ghost = frame && roster && from && from.width > 4 && !still() ? roster.cloneNode(true) as HTMLElement : null;
    flushSync(() => { clearDrag(); setMode("away"); });
    blink();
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
  const comeBack = () => { setMode("full"); blink(); };
  const end = (event: PointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    // Pointerup can arrive before the scheduled frame, or at a newer coordinate than the last move.
    let moved = current.moved;
    const released = event.clientX - current.startX;
    if (event.type === "pointerup" && (moved !== null || Math.abs(released) >= 2)) moved = released;
    if (moved === null) { clearDrag(); return; }
    const at = draggedWidth(current, moved);
    const next = landing(at, canLeave);
    if (next === "away") { leave(); return; }
    clearDrag();
    if (next === "full") setWidth(clamp(at, ROSTER_MIN, ROSTER_MAX));
    setMode(next);
  };
  const locateGrip = (event: PointerEvent<HTMLElement>) => {
    top.current = event.currentTarget.getBoundingClientRect().top;
    event.currentTarget.style.setProperty("--mau-grip-y", (event.clientY - top.current) + "px");
  };
  const draw = (current: RosterDrag, separator: HTMLElement) => {
    current.frame = null;
    if (current.moved === null) return;
    const at = draggedWidth(current, current.moved);
    const shown = at < STRIP_AT ? "strip" : "full";
    if (shown !== current.shown) {
      current.shown = shown;
      setPreview(shown);
      blink(current.eyes);
    }
    const roster = current.roster;
    roster.toggleAttribute("data-dragging", true);
    roster.style.width = at + "px";
    roster.style.setProperty("--mau-roster-squeeze", String(clamp((ROSTER_MIN - at) / (ROSTER_MIN - STRIP_AT), 0, 1)));
    roster.style.setProperty("--mau-roster-thin", String(clamp(1 - at / ROSTER_STRIP, 0, 1)));
    current.eyes?.style.setProperty("--mau-cat-look", String(clamp(current.moved / 140, -1, 1)));
    separator.style.setProperty("--mau-grip-y", current.gripY + "px");
    const target = landing(at, canLeave);
    const label = target === "away" ? (zh ? "松手收起" : "Let go to put away")
      : target === "strip" ? (zh ? "松手成头像条" : "Let go for avatars") : String(Math.max(ROSTER_MIN, at));
    if (current.badge.textContent !== label) current.badge.textContent = label;
  };
  const seam = {
    ref: bindSeam,
    onDoubleClick: () => { setWidth(ROSTER_DEFAULT); setMode("full"); },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const left = event.key === "ArrowLeft";
      if (settled === "strip") { if (!left) setMode("full"); else if (canLeave) leave(); return; }
      if (left && width <= ROSTER_MIN) { setMode("strip"); blink(); return; }
      setWidth((current) => clamp(current + (left ? -16 : 16), ROSTER_MIN, ROSTER_MAX));
    },
    onPointerEnter: locateGrip,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      const roster = stage.current?.querySelector<HTMLElement>(".mau-roster");
      if (drag.current || !roster || !badge.current || event.button !== 0) return;
      // Without this a drag that starts over selected text becomes the browser's own drag, which cancels the pointer.
      event.preventDefault();
      getSelection()?.removeAllRanges();
      event.currentTarget.setPointerCapture(event.pointerId);
      locateGrip(event);
      drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: drawn, shown: settled,
        moved: null, gripY: event.clientY - top.current, frame: null, roster, badge: badge.current, eyes: document.querySelector<SVGElement>(".mau-mark-eyes") };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const current = drag.current;
      const separator = event.currentTarget, gripY = event.clientY - top.current;
      if (!current) { separator.style.setProperty("--mau-grip-y", gripY + "px"); return; }
      if (current.pointerId !== event.pointerId) return;
      current.gripY = gripY;
      const moved = event.clientX - current.startX;
      if (current.moved === null && Math.abs(moved) < 2) {
        separator.style.setProperty("--mau-grip-y", gripY + "px");
        return;
      }
      current.moved = moved;
      if (current.frame === null) current.frame = requestAnimationFrame(() => draw(current, separator));
    },
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
  };
  return { stage, mode: preview ?? settled, width, drawn, badge, seam, comeBack };
}
