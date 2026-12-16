import { useState, useEffect, useRef } from "react";
import { Modal } from "@olorinm/agent-ui/app";
import * as Popover from "@radix-ui/react-popover";
import type { SessionUsage, UsageSummary } from "./api/client";

export function compact(n: number) {
  return n >= 1e6 ? Number((n / 1e6).toFixed(2)) + "M" : n >= 1000 ? Number((n / 1000).toFixed(1)) + "K" : String(n);
}
export function duration(ms: number, zh = true) {
  if (ms < 1000) return zh ? "<1 秒" : "<1s";
  const s = Math.floor(ms / 1000);
  return s >= 3600
    ? Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m"
    : s >= 60
      ? Math.floor(s / 60) + "m " + (s % 60) + "s"
      : s + "s";
}
export function amount(u: UsageSummary) {
  const n = u.pricing?.amount;
  return n == null ? "—" : n > 0 && n < .01 ? "<$0.01" : "$" + n.toFixed(2);
}
export function cacheShare(u: UsageSummary) {
  const total = u.input + u.cached + u.cacheWrite;
  return !u.known?.cached || !total || u.coverage.missing || u.coverage.partial
    ? "—" : (100*u.cached/total).toFixed(1)+"%";
}
export function ContextMeter({ usage: u, zh }: { usage: SessionUsage; zh: boolean }) {
  const percent = u.capacity && u.capacity > 0 && u.context != null ? Math.min(100, u.context*100/u.capacity) : null;
  const stats = [
    [zh ? "当前上下文" : "Current context", u.context == null ? (zh ? "未上报" : "Not reported") : compact(u.context) + " Token"],
    [zh ? "上下文上限" : "Context limit", u.capacity ? compact(u.capacity) : (zh ? "未知" : "Unknown")],
    [zh ? "缓存读取占比" : "Cache read share", cacheShare(u)],
    [zh ? "累计耗时" : "Run time", u.durationMs == null ? "—" : duration(u.durationMs, zh)],
    [zh ? "已计价金额" : "Priced amount", amount(u)],
    [zh ? "计价覆盖" : "Price coverage", u.pricing ? u.pricing.priced + " / " + (u.pricing.priced+u.pricing.unpriced) : "—"],
  ];
  const [state, set] = useState<"hover" | "pin" | "closed">("closed");
  const timer = useRef<number>(0);
  const keep = () => window.clearTimeout(timer.current);
  const leave = () => {
    keep();
    timer.current = window.setTimeout(() => set((v) => (v === "hover" ? "closed" : v)), 150);
  };
  useEffect(() => keep, []);
  return (
    <Popover.Root
      open={state !== "closed"}
      onOpenChange={(v) => {
        keep();
        set(v ? "pin" : "closed");
      }}
    >
      <Popover.Anchor asChild>
        <button
          type="button"
          aria-expanded={state !== "closed"}
          onClick={() => {
            keep();
            set((v) => (v === "pin" ? "closed" : "pin"));
          }}
          className="opengrove-action mau-meter"
          aria-label={zh ? "上下文用量" : "Context usage"}
          onPointerEnter={(e) => {
            keep();
            if (e.pointerType === "mouse") set((v) => (v === "pin" ? v : "hover"));
          }}
          onPointerLeave={leave}
        >
          {percent == null ? <span className="mau-context-text">{u.context == null ? "—" : compact(u.context)}</span> : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="8" cy="8" r="6.6" opacity=".23" />
            <circle
              cx="8"
              cy="8"
              r="6.6"
              transform="rotate(-90 8 8)"
              pathLength="100"
              strokeDasharray={percent + " 100"}
              strokeLinecap={percent === 0 ? "butt" : "round"}
            />
          </svg>}
        </button>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          className="mau-readout"
          side="top"
          align="end"
          sideOffset={8}
          collisionPadding={10}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onPointerEnter={keep}
          onPointerLeave={leave}
          onInteractOutside={(event) => {
            if ((event.target as Element)?.closest?.(".mau-meter")) event.preventDefault();
          }}
        >
          {stats.map(([label, value]) => (
            <div key={label}>
              <span>{label}</span>
              <span>{value}</span>
            </div>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// Text stays local to the draft. Only the original text travels with the message.
export function usePastes(zh: boolean) {
  const [byChat, set] = useState<Record<string, string[]>>({});
  const [preview, show] = useState<string>();
  const name = zh ? "粘贴文本" : "Pasted text";
  const info = (text: string) =>
    text.split(/\r\n?|\n/).length + (zh ? " 行" : " lines") + " · " + (new Blob([text]).size / 1024).toFixed(1) + " KB";
  const text = (key: string, draft: string) => [draft, ...(byChat[key] ?? [])].filter(Boolean).join("\n\n");
  return {
    text,
    snapshot: (drafts: Record<string, string>) => ({
      ...drafts,
      ...Object.fromEntries(Object.keys(byChat).map((key) => [key, text(key, drafts[key] ?? "")])),
    }),
    pending: Object.values(byChat).some((items) => items.length),
    clear: (key: string) =>
      set((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }),
    viewer: preview ? (
      <Modal
        open
        onOpenChange={(v) => {
          if (!v) show(undefined);
        }}
        title={name + " · " + info(preview)}
        closeLabel={zh ? "关闭预览" : "Close preview"}
      >
        <pre className="mau-preview-text">{preview}</pre>
      </Modal>
    ) : null,
    props: (key: string) => ({
      onLongText: (value: string) => set((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), value] })),
      onPreviewClip: (id: string) => show(byChat[key]?.[Number(id.slice(5))]),
    }),
    attachments: (key: string) =>
      (byChat[key] ?? []).map((value, i) => ({
        id: "clip:" + i,
        name,
        kind: "text" as const,
        detail: info(value),
        onRemove: () => set((prev) => ({ ...prev, [key]: (prev[key] ?? []).filter((_, j) => j !== i) })),
      })),
  };
}
