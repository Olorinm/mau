import { useEffect, useRef, useState, type ReactNode } from "react";
import { ImagePreview } from "@olorinm/agent-ui";
import type { AttachmentRef, LedgerApi } from "../api/ledger";

// An optimistic bubble is replaced by its ledger event under a new React key.
// Reuse the local authenticated read during that handoff, scoped to one API session.
const thumbnails = new WeakMap<LedgerApi, Map<string, Promise<Blob>>>();
function thumbnailBytes(api: LedgerApi, attachmentId: string) {
  let reads = thumbnails.get(api);
  if (!reads) thumbnails.set(api, reads = new Map());
  const existing = reads.get(attachmentId);
  if (existing) return existing;
  const read = api.downloadAttachment(attachmentId);
  reads.set(attachmentId, read);
  const release = () => reads.delete(attachmentId);
  void read.then(() => setTimeout(release, 500), release);
  return read;
}

export function AttachmentImage({ api, attachment, thumbnail = false, fallback }: {
  api: LedgerApi; attachment: AttachmentRef; thumbnail?: boolean; fallback: ReactNode;
}) {
  const { attachmentId, name } = attachment;
  const directUrl = api.directImageUrl(attachmentId);
  const image = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState<{ api: LedgerApi; attachmentId: string; url: string | null }>();
  const [expanded, setExpanded] = useState<string>();
  const src = loaded?.api === api && loaded.attachmentId === attachmentId ? loaded.url : directUrl;

  useEffect(() => {
    if (directUrl || !image.current) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      try {
        const bytes = await (thumbnail ? thumbnailBytes(api, attachmentId) : api.downloadAttachment(attachmentId, controller.signal));
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(bytes);
        setLoaded({ api, attachmentId, url: objectUrl });
      } catch {
        if (!controller.signal.aborted) setLoaded({ api, attachmentId, url: null });
      }
    }
    // Local thumbnails need a fetch, so defer it just as the browser defers a lazy img in a long chat.
    let observer: IntersectionObserver | undefined;
    if (thumbnail && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect();
          void load();
        }
      }, { rootMargin: "300px" });
      observer.observe(image.current);
    } else {
      void load();
    }
    return () => {
      observer?.disconnect();
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, attachmentId, directUrl, thumbnail]);

  if (src === null) return fallback;
  const img = <img ref={image} src={src} alt={name} className={thumbnail ? undefined : "mau-side-image"}
    loading={thumbnail ? "lazy" : "eager"} onError={() => { if (src) setLoaded({ api, attachmentId, url: null }); }} />;
  if (!thumbnail) return img;
  return <>
    <button type="button" className="mau-attachment-image" title={name} disabled={!src} onClick={() => setExpanded(src)}>{img}</button>
    {src && expanded === src ? <ImagePreview image={{ src, alt: name }} onClose={() => setExpanded(undefined)} /> : null}
  </>;
}
