import type { MessagePart } from "@olorinm/agent-ui";
import type { ChatResourceAction, ChatResourceRef } from "@olorinm/agent-ui/pages";

type MauNativeMessage =
  | { action: "openUrl" | "openDownload"; url: string }
  | { action: "openPath" | "revealPath"; path: string };

interface MauNativeBridge {
  postMessage(message: MauNativeMessage): void;
}

export function nativeBridge(): MauNativeBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const webkit = (window as { webkit?: { messageHandlers?: { mauNative?: MauNativeBridge } } }).webkit;
  return webkit?.messageHandlers?.mauNative;
}

/**
 * Rewrites `file:///` Markdown links outside fenced/inline code to POSIX paths so `@olorinm/agent-ui`'s
 * `resolveMarkdownFileResource` upgrades them to clickable local file references instead of `react-markdown`'s
 * default URL sanitizer stripping the `file:` scheme. Also normalizes `#L10-L20` ranges to `#L10`.
 */
export function normalizeFileMarkdownLinks(markdown: string): string {
  if (!markdown || !markdown.includes("file://")) return markdown;
  const lines = markdown.split("\n");
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0]!;
      if (!fence) {
        fence = { char, length: marker.length };
        continue;
      }
      if (fence.char === char && marker.length >= fence.length && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fence = null;
        continue;
      }
    }
    if (fence || !line.includes("file://")) continue;
    lines[i] = rewriteLineOutsideInlineCode(line);
  }
  return lines.join("\n");
}

function rewriteLineOutsideInlineCode(line: string): string {
  let out = "";
  let pos = 0;
  while (pos < line.length) {
    const tickStart = line.indexOf("`", pos);
    if (tickStart === -1) {
      out += replaceFileLinkTargets(line.slice(pos));
      break;
    }
    if (tickStart > pos) out += replaceFileLinkTargets(line.slice(pos, tickStart));
    let ticks = 1;
    while (tickStart + ticks < line.length && line[tickStart + ticks] === "`") ticks++;
    const delimiter = "`".repeat(ticks);
    const closeIdx = line.indexOf(delimiter, tickStart + ticks);
    if (closeIdx === -1) {
      out += line.slice(tickStart);
      break;
    }
    out += line.slice(tickStart, closeIdx + ticks);
    pos = closeIdx + ticks;
  }
  return out;
}

function replaceFileLinkTargets(segment: string): string {
  return segment.replace(
    /\]\(\s*<?file:\/\/(?:localhost)?(\/[^)\s>]+)>?\s*\)/gi,
    (_match, rawPath: string) => {
      const normalized = rawPath.replace(/#L(\d+)(?:-L?\d+)?$/i, "#L$1");
      return `](${normalized})`;
    },
  );
}

export function normalizePartFileLinks(parts: MessagePart[]): MessagePart[] {
  return parts.map((part) => {
    if (part.type !== "text" || !part.text.includes("file://")) return part;
    const next = normalizeFileMarkdownLinks(part.text);
    return next === part.text ? part : { ...part, text: next };
  });
}

function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function copyText(value: string): Promise<boolean> {
  if (!value) return Promise.resolve(false);
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(value).then(() => true, () => fallbackCopy(value));
  }
  return Promise.resolve(fallbackCopy(value));
}

function fallbackCopy(value: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function openChatResource(
  resource: ChatResourceRef,
  action: ChatResourceAction | undefined,
  options: { notify?(message: string): void; preview?(path: string): void; zh: boolean },
): void {
  const bridge = nativeBridge();
  const effectiveAction = action ?? "preview";

  if (effectiveAction === "copy-path" || effectiveAction === "copy-contents") {
    const target = resource.origin === "http"
      ? (resource.uri ?? resource.title)
      : (resource.path ?? resource.uri ?? resource.title);
    void copyText(target).then((copied) => {
      if (!copied) return;
      options.notify?.(
        resource.origin === "http"
          ? (options.zh ? "已复制链接" : "Link copied")
          : (options.zh ? "已复制路径" : "Path copied"),
      );
    });
    return;
  }

  const httpUrl = safeHttpUrl(resource.uri);
  if (resource.origin === "http" || httpUrl) {
    if (!httpUrl) return;
    if (bridge) {
      bridge.postMessage({ action: "openUrl", url: httpUrl });
    } else if (typeof window !== "undefined") {
      window.open(httpUrl, "_blank", "noopener,noreferrer");
    }
    return;
  }

  const path = resource.path;
  if (!path) return;

  // Links and cards both request preview on activation. HTML only offers explicit source access.
  const file = resource.origin === "local" || resource.origin === "workspace" || resource.origin === "mounted-app";
  if (file && options.preview && (effectiveAction === "preview" || effectiveAction === "source") &&
      resource.actions?.includes(effectiveAction)) {
    options.preview(path);
    return;
  }
  if (effectiveAction === "source") {
    options.notify?.(options.zh ? "此对话无法预览源码" : "Source preview unavailable in this chat");
    return;
  }

  if (bridge && path.startsWith("/")) {
    const open = effectiveAction === "open" || (file && effectiveAction === "preview");
    bridge.postMessage({ action: open ? "openPath" : "revealPath", path });
    return;
  }

  void copyText(path).then((copied) => {
    if (!copied) {
      options.notify?.(options.zh ? `请在本机打开 ${path}` : `Open locally: ${path}`);
      return;
    }
    options.notify?.(
      options.zh
        ? "已复制文件路径"
        : "File path copied",
    );
  });
}
