import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Copy, Download, Minus, Plus, X } from "lucide-react";
import type { ChatImagePayload } from "./markdown.js";
import { useChatLabels } from "./provider.js";

const fit = { zoom: 100, x: 0, y: 0 };
const minZoom = 25, maxZoom = 800;
const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

async function clipboardPng(image: HTMLImageElement) {
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(image, 0, 0);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(), "image/png"));
}

/** Reuse the authenticated blob, inline image or same-origin URL without a second API request. */
export async function downloadImage(image: ChatImagePayload, fileName: string) {
  const link = document.createElement("a");
  link.href = image.src;
  link.download = fileName;
  link.click();
}

export function ImagePreview({ image, onClose, fileName = image.alt || "image", onDownload = downloadImage }: {
  image: ChatImagePayload;
  fileName?: string;
  onClose(): void;
  onDownload?(image: ChatImagePayload, fileName: string): Promise<void>;
}) {
  const { t } = useChatLabels();
  const dialog = useRef<HTMLDialogElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [view, setView] = useState(fit);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  function zoomBy(step: number, point?: { x: number; y: number }) {
    setView(current => {
      const zoom = Math.min(maxZoom, Math.max(minZoom, current.zoom + step));
      if (zoom <= 100) return { ...fit, zoom };
      const ratio = zoom / current.zoom;
      // Keep the pixel under the pointer still while zooming.
      return { zoom, x: current.x * ratio + (point?.x ?? 0) * (1 - ratio),
        y: current.y * ratio + (point?.y ?? 0) * (1 - ratio) };
    });
  }

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.focus({ preventScroll: true });
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (!event.deltaY) return;
      // Trackpads send much smaller, more frequent deltas than a mouse wheel.
      const step = event.deltaMode === 0 ? Math.min(25, Math.max(1, Math.round(Math.abs(event.deltaY) / 4))) : 25;
      const point = event.target === picture.current
        ? { x: event.clientX - element.clientWidth / 2, y: event.clientY - element.clientHeight / 2 } : undefined;
      zoomBy(event.deltaY < 0 ? step : -step, point);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    const resize = () => setView(fit);
    window.addEventListener("resize", resize);
    return () => {
      element.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", resize);
      element.close();
    };
  }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);

  function keyDown(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case "Escape": onClose(); break;
      case "+": case "=": zoomBy(25); break;
      case "-": zoomBy(-25); break;
      case "0": setView(fit); break;
      default: return;
    }
    event.preventDefault();
  }

  async function action(kind: "copy" | "download") {
    if (busy) return;
    setBusy(true);
    setFeedback("");
    try {
      if (kind === "copy") {
        // WebKit requires write() in the click gesture. Only the PNG encoding may be deferred.
        await navigator.clipboard.write([new ClipboardItem({ "image/png": clipboardPng(picture.current!) })]);
        setFeedback(t("common.copied"));
      } else await onDownload(image, fileName);
    } catch {
      setFeedback(t(kind === "copy" ? "chat.copyFailed" : "chat.imageDownloadFailed"));
    } finally {
      setBusy(false);
    }
  }

  // The page stylesheet is scoped to .af-scope. Carry it into the portal without the message's stacking context.
  return createPortal(
    <dialog ref={dialog} className="af-scope thread-image-lightbox" aria-label={image.alt || t("chat.imagePreview")}
      onKeyDown={keyDown} onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}>
      <img ref={picture} src={image.src} alt={image.alt} draggable={false}
        data-zoomed={view.zoom > 100}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom / 100})` }}
        onPointerDown={event => {
          if (view.zoom <= 100 || event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (start?.id !== event.pointerId || view.zoom <= 100) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setView({ zoom: view.zoom, x: clamp(event.clientX - start.x, rect.width / 2),
            y: clamp(event.clientY - start.y, rect.height / 2) });
        }}
        onLostPointerCapture={() => { drag.current = null; }} />
      <div className="thread-image-lightbox-actions">
        {feedback && <span role="status">{feedback}</span>}
        <button type="button" aria-label={t("chat.copyImage")} title={t("chat.copyImage")} aria-disabled={busy}
          onClick={() => void action("copy")}><Copy /></button>
        <button type="button" aria-label={t("chat.downloadImage")} title={t("chat.downloadImage")} aria-disabled={busy}
          onClick={() => void action("download")}><Download /></button>
        <button type="button" aria-label={t("chat.closePreview")} title={t("chat.closePreview")} onClick={onClose}><X /></button>
      </div>
      <div className="thread-image-lightbox-zoom">
        <button type="button" aria-label={t("chat.zoomOut")} title={t("chat.zoomOut")} disabled={view.zoom <= minZoom}
          onClick={() => zoomBy(-25)}><Minus /></button>
        <button type="button" aria-label={t("chat.resetZoom")} title={t("chat.resetZoom")}
          onClick={() => setView(fit)}>{view.zoom}%</button>
        <button type="button" aria-label={t("chat.zoomIn")} title={t("chat.zoomIn")} disabled={view.zoom >= maxZoom}
          onClick={() => zoomBy(25)}><Plus /></button>
      </div>
    </dialog>,
    document.body,
  );
}
